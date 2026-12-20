import { paymentContext } from './meaning'
import type { PARTICLE_SCENES } from '../lib/settings'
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
    re: /^(?:bullet.*|gun(?:s|shot.*|fire)?|shoot.*|shot(?:s)?|trigger.*|recoil|ricochet.*|sniper.*|rifle.*|glock.*|draco|choppa|uzi|ak47|ammo|caliber|crosshair.*|aim(?:ing)?|headshot.*|shell(?:s)?|hollow(?:s)?|mag(?:azine)?|revolver|pistol.*|пул[яиюей].*|выстрел.*|стреля.*|застрел.*|пристрел.*|курок|курк.*|обойм.*|патрон.*|гильз.*|рикошет.*|ствол(?:ы|а|ом|ов)?|пистолет.*|револьвер.*|глок.*|калаш.*|автомат.*|снайпер.*|прицел.*|мишен.*|калибр.*|дроб[ьию]|картеч.*|залп.*)$/u,
  },
  {
    fx: 'teardrop',
    weight: 4.3,
    re: /^(?:tears?|teardrops?|tearstained|cry|cries|cried|crying|cryin|wept|weeps?|weeping|sob(?:s|bing|bed)?|raindrops?|droplets?|drip(?:s|ping|ped)?|dew(?:drop)?|downpour|drenched|soaked|слез(?:а|ы|у|е|ой|ою|ам|ами|ах|инк[аиу]|инкой|к[аиу])?|плач(?:у|ь|ешь|ет|ем|ут|ете|а)?|(?:за|рас)?плак(?:ать|ал|ала|али|ался|алась|ались|аться)|заплач(?:у|ет|ешь|ут)|рыда(?:ть|л|ла|ли|ю|ешь|ет|ют)|всхлип(?:ы|нул|нула|ываю)?|капл(?:я|и|е|ю|ей|ями)|капель|капа(?:ть|ет|ют)|ливень|ливн(?:я|и|ем|ю|ей)|рос[аыуеой]|промок(?:ла|ли|ну)?|насквозь|влажн(?:ый|ая|ые)|стека(?:ть|ет|ют)|l[aá]grimas?|larmes?)$/u,
  },
  {
    fx: 'lightning',
    weight: 4.3,
    re: /^(?:lightning|thunderbolt.*|volt(?:s|age)?|watt(?:s)?|shock(?:ed|ing|wave)?|electr.*|spark(?:s|ing)?|flash(?:es|ed|ing)?|strobe(?:s)?|laser(?:s)?|plasma|arc(?:s)?|surge|zap.*|taser|highvoltage|молни.*|разряд.*|ток(?:а|ом|у|и)?|электр.*|искр[аыуеой]?.*|вспыш.*|вспых.*|стробоскоп.*|лазер.*|плазм.*|шокер.*|коротк.*|напряжен.*|ослепител.*)$/u,
  },
  {
    fx: 'phantom',
    weight: 4.2,
    re: /^(?:ghost.*|phantom.*|specter|spectre|spirit(?:s)?|die(?:d|s)?|dying|death|dead(?:ly)?|corpse(?:s)?|grave(?:s|yard)?|coffin(?:s)?|tomb(?:s|stone)?|cemetery|skull(?:s)?|skeleton.*|bone(?:s)?|vamp(?:ire.*)?|witch.*|monster(?:s)?|demon(?:s|ic)?|reaper|nightmare(?:s)?|curse(?:d|s)?|haunt.*|abyss|darkness|doom(?:ed)?|funeral|morgue|kill(?:s|ed|er|ing)?|murder.*|homicid.*|призрак.*|привидени.*|фантом.*|дух(?:и|ов|ам)?|умр(?:у|ешь|ет|ем|ут)|умер.*|умир.*|смерт.*|мертв.*|труп(?:ы|ов)?|могил.*|гроб.*|кладбищ.*|склеп.*|морг.*|череп.*|скелет.*|кост[ьией].*|вампир.*|ведьм.*|монстр.*|чудовищ.*|кошмар.*|прокля.*|казн.*|похорон.*|убий.*|убил.*|убить|убь[юешьет]|бездна|бездн.*|пропаст.*|потусторон.*|летуч.*|катакомб.*|muerte|mort|tod)$/u,
  },
  {
    fx: 'glitch',
    weight: 4,
    re: /^(?:glitch(?:es|ed|ing)?|static|matrix|corrupt(?:ed)?|distort(?:ed|ion)?|cyber(?:punk)?|simulac.*|pixel.*|reboot|syntax|malware|error(?:s)?|virus.*|signal(?:s)?|fake|hologram.*|tape(?:s)?|cassette(?:s)?|vhs|screen(?:s)?|monitor(?:s)?|autotune|overdrive|noise|radio|frequenc.*|cipher|hack(?:ed|er|ing)?|android|cyborg|clone(?:s)?|bug(?:s)?|lag(?:s|ging)?|offline|online|delete(?:d)?|erase(?:d)?|circuit.*|binary|digital|глюк.*|глитч.*|сбо[йия].*|матриц.*|помех.*|пиксел.*|аномал.*|ошибк.*|вирус.*|фейк.*|сигнал.*|кибер.*|кассет.*|пленк.*|вхс|экран.*|монитор.*|автотюн.*|перегруз.*|дисторшн|шум(?:ы|а|ом)?|радио|частот.*|шифр.*|взлом.*|нейро.*|робот.*|клон.*|симуляц.*|баг(?:и|ов)?|лаг(?:и|ает)?|завис.*|перезагруз.*|удал(?:ить|ен.*)|стер(?:еть|ла|ли|т)|оффлайн|онлайн|цифров.*)$/u,
  },
  {
    fx: 'intox',
    weight: 4,
    re: /^(?:poison.*|toxic|venom.*|potion.*|wock.*|codeine|promethazine|lean|xan.*|perc.*|molly|ecstasy|euphoria|nirvana|trance|hypnot.*|hallucin.*|acid|henny|hennessy|tequila|whiskey|vodka|champagne|wine|liquor|cognac|absinthe|martini|cocktail(?:s)?|drunk|wasted|hangover|overdos.*|sippin.*|trippin.*|poppin.*|pill(?:s)?|syrup|nicotine|cigarette(?:s)?|ashtray|blunt(?:s)?|joint(?:s)?|dizzy|intoxic.*|addict.*|sedat.*|dope|яд(?:а|у|ом|е|овит.*)?|отрав.*|токсик.*|токсич.*|зель[еяю].*|дурман.*|одурман.*|пьян.*|опьян.*|хмел.*|похмел.*|овердоз.*|передоз.*|таблетк.*|капсул.*|сироп.*|кодеин.*|ксан.*|перк.*|эйфори.*|экстаз.*|нирван.*|транс(?:е|а)?|гипноз.*|галлюцинац.*|трип(?:у.*)?|угар.*|виски|текил.*|водк.*|шампан.*|вин[оауе]|коньяк.*|абсент.*|мартини|коктейл.*|бокал.*|никотин.*|сигарет.*|пепельниц.*|косяк.*|кайф.*|доз[аыуе]|зависим.*|веном|veneno|toxique)$/u,
  },
  {
    fx: 'fracture',
    weight: 4,
    re: /^(?:slash.*|slice.*|knife|knives|scar(?:s|red)?|blood.*|bleed.*|wound.*|stab.*|razor.*|katana|dagger.*|blade.*|sword(?:s)?|shatter.*|splinter.*|sever.*|broken|break(?:s|ing)?|heartbreak.*|crack(?:s|ed|ing)?|rip(?:s|ped|ping)?|torn|cut(?:s|ting)?|betray.*|fang(?:s)?|thorn(?:s)?|claw(?:s)?|vein(?:s)?|choke.*|strangl.*|thirst(?:y)?|starv.*|trap(?:ped)?|chain(?:s|ed)?|cage(?:d)?|нож(?:и|а|у|ом|ей)?|порез.*|режет|режь|шрам.*|рубец|рубц.*|кров[ьию].*|кровав.*|кровоточ.*|бритв.*|ран[аыуе].*|изран.*|вдребезг.*|осколк.*|осколок|рассек.*|катан.*|кинжал.*|лезви.*|клинк.*|клинок|меч(?:и|ом|а)?|разби.*|сломан.*|слома.*|раскол.*|трещин.*|треск.*|разорв.*|рвет.*|дыр[аыук].*|клык.*|шип(?:ы|ов|ами)|колюч.*|когт.*|цеп[ьией].*|капкан.*|клетк[аиуе]|петл[яиюе]|удуш.*|задохн.*|жажд[аыуеой]|голод.*|вен[аыуах]|запясть.*|преда.*|sangre|blut)$/u,
  },
  {
    fx: 'tremor',
    weight: 4,
    re: /^(?:psycho.*|crazy|insane|lunatic|unhinged|deranged|madness|maniac|panic.*|rage|raging|furious|fury|wrath|hatred|hate(?:s|d)?|angry|anger|scream.*|shriek.*|howl.*|yell.*|chaos|chaotic|riot|mayhem|havoc|violent|violence|trembl.*|shiver.*|quake.*|paranoid|paranoia|anxious|anxiety|nerve(?:s)?|nervous|agony|seizure|spasm|phobia|berserk|fear(?:s|less)?|terror|terrified|wild|reckless|suicidal|possessed|псих.*|сумасшедш.*|свихн.*|чокнут.*|безум.*|маньяк.*|ярост.*|гнев.*|злост.*|ненавист.*|ненавиж.*|паник.*|тревог.*|тревож.*|фоби.*|нерв.*|агони.*|конвульс.*|спазм.*|ломк[аиуе]|истери.*|хаос.*|хаотич.*|бунт.*|дрож.*|тряс.*|крик.*|крич.*|ору|орет|вопл.*|вой|воет|стон.*|рыч.*|бешен.*|сорв.*|страх.*|ужас.*|дик(?:ий|о|ая|ие)|параной.*|суицид.*|одержим.*|бес(?:ы|ов|ами)|loco|rabia)$/u,
  },
  {
    fx: 'ember',
    weight: 4,
    re: /^(?:fire|fires|fiery|burn(?:s|ed|ing)?|flame(?:s|ing)?|blaze|blazing|inferno|ember(?:s)?|ash(?:es)?|coal(?:s)?|smolder.*|torch(?:es)?|candle(?:s)?|lighter|match(?:es)?|lava|magma|volcan.*|scorch.*|ignite.*|molten|fever|boil(?:s|ing)?|hell(?:fire)?|devil(?:s)?|satan|lucifer|arson|flare(?:s)?|crimson|scarlet|sunset|sunrise|desert|heat|hot|огонь|огн[яеюи].*|огнен.*|гор(?:ит|ят|ю|ишь|еть|ел.*)|сгор.*|догор.*|пожар.*|плам[яе].*|пыла.*|пепел|пепл.*|дотла|угол[ьяей].*|уголек|тле[еют].*|факел.*|свеч[аиуеой].*|спичк.*|зажигалк.*|лава|магм.*|вулкан.*|раскал.*|лихорадк.*|кип(?:ит|ят|еть|яток)|пекл[оае]|ад(?:а|у|ом|е|ск.*)?|дьявол.*|сатан.*|люцифер|демон.*|жар(?:а|ко|кий|ом)?|зно[йя]|пустын.*|закат.*|рассвет.*|багров.*|жжет|испепел.*|костер|костр.*|fuego|flamme|feuer)$/u,
  },
  {
    fx: 'frost',
    weight: 4,
    re: /^(?:ice|icy|iceberg(?:s)?|icicle(?:s)?|cold(?:er|est)?|freez.*|frozen|frost.*|snow.*|winter|crystal.*|blizzard.*|glacier.*|arctic|polar|north(?:ern)?|siberia|tundra|hail|sleet|permafrost|porcelain|marble|subzero|chill.*|numb(?:ness)?|лед|льд[ауеы].*|льдин.*|ледян.*|ледене.*|гололед|айсберг.*|сосульк.*|холод.*|хлад.*|зим[аыуеой].*|снег.*|снеж.*|сугроб.*|мороз.*|замерз.*|мерзн.*|продрог.*|окочене.*|кристалл.*|хрустал.*|фарфор.*|мрамор.*|север.*|арктик.*|сибирь|полюс.*|январ.*|феврал.*|декабр.*|стуж.*|ине[йя]|вьюг.*|метел.*|айс|остыл.*|hielo|glace|kalt|schnee)$/u,
  },
  {
    fx: 'gleam',
    weight: 3.2,
    re: /^(?:cash|money|bucks?|benjamins|hundreds|commas|bank|vault|rich|wealth.*|million.*|billion.*|racks|bands|guap|gwap|rolex|cartier|gucci|prada|balenci.*|diamond.*|pearl(?:s)?|ruby|sapphire|emerald|platinum|chrome|silver|steel|gold(?:en)?|shine|shining|glow.*|gleam.*|glitter.*|glint|sparkl.*|blinding|spotlight|disco|club|paparazzi|glamour|swag|flex.*|star(?:s|light)?|sun(?:light)?|moon(?:light)?|angel.*|heaven.*|halo|divine|god(?:dess)?|crown.*|throne|royal|king|queen|luxury|drip|бриллиант.*|алмаз.*|жемчуг.*|рубин.*|сапфир.*|изумруд.*|золот.*|серебр.*|платин.*|хром.*|сталь.*|глянец|глянц.*|гламур.*|дискошар.*|клуб(?:е|ы|ах)?|вклубе|софит.*|прожектор.*|к[еэ]ш|мани|бабк(?:и|ах|ам)|бабл[оауе]|деньг.*|денег|лаве|купюр.*|наличк.*|банкнот.*|доллар.*|евро|пачк[аиу]|миллион.*|миллиард.*|лямы?|ролекс.*|картье|гуччи|прада|баленси.*|сваг|свэг|флекс.*|дрип|люкс.*|карат.*|корон[аыуе].*|трон(?:е|а)?|корол.*|королев.*|бог(?:и|а|ом)?|божеств.*|свято[йяеи]|нимб|звезд.*|солнц.*|лун[аыуеой]|ангел.*|ра[йюе]|свет(?:а|у|ом|е|ит)?|ослеп.*|блик(?:и|ов|ами)?|фейерверк.*|салют.*|сверк.*|блеск.*|блест.*|сия.*|diamant.*|dinero)$/u,
  },
  {
    fx: 'ripple',
    weight: 3.2,
    re: /^(?:rain(?:s|ed|ing|y)?|water(?:s)?|ocean.*|sea(?:s)?|drown.*|sink(?:ing|s)?|undertow|storm.*|hurricane|typhoon|flood.*|river(?:s)?|lake(?:s)?|puddle(?:s)?|stream(?:s)?|wave(?:s)?|ripple.*|tide(?:s)?|current(?:s)?|deep(?:er|est)?|tsunami|glass|mirror(?:s)?|reflect.*|echo(?:es|ing)?|rhythm|дожд[ьияюе].*|вод[аыуеой]|океан.*|мор[еяю].*|морск.*|тон(?:у|ешь|ет|ем|ут)|утон.*|захлеб.*|глубин.*|омут.*|дно|дна|дне|гроз[аыуеой]|шторм.*|ураган.*|цунами|наводнен.*|волн[аыуе].*|прилив.*|отлив.*|течени.*|рек[аиуеой]|озер[оауе]|руче[йя]|луж[аиеуах]|стекл[оаеу].*|зеркал.*|отраж.*|эхо.*|ритм.*|туч[аиуей]|lluvia|pluie|regen)$/u,
  },
  {
    fx: 'haze',
    weight: 3,
    re: /^(?:smoke|smoking|smoky|fog(?:gy)?|mist(?:y)?|haze|hazy|cloud(?:s|y)?|vapor|exhale|inhale|breathe|breath|shadow(?:s)?|silhouette(?:s)?|mirage|illusion(?:s)?|twilight|dusk|gloom(?:y)?|dust(?:y)?|veil|vanish.*|disappear.*|evaporat.*|melt(?:s|ing)?|fading|faded|fade|blur(?:ry|red)?|alone|lonely|solitude|nowhere|nobody|lost|forgotten|silence|silent|quiet|whisper.*|void|empty|emptiness|memory|memories|nostalgi.*|forget|oblivion|insomnia|lullaby|dream(?:s|ing)?|sleep.*|дым.*|туман.*|облак.*|пелен.*|вуал.*|пыл[ьию]|выдох.*|вдох.*|дыш.*|тен[ьию].*|силуэт.*|мираж.*|иллюзи.*|тьм[аыуе]|темнот.*|мрак.*|сумерк.*|полумрак|пасмурн.*|исчез.*|испар.*|раствор.*|та(?:ет|ют|ять)|угас.*|погас.*|одинок.*|никуда|нигде|потерян.*|пропал.*|забыт.*|тишин.*|тихо|молч.*|шепот.*|шепч.*|пуст(?:о|ота|оты|оте|ой)|память|воспоминан.*|ностальги.*|забы.*|забвен.*|бессонниц.*|мгл[аеу]|сон|сны|сн(?:ов|ам|ами|ах)|мечт.*|humo|ombre|nebel)$/u,
  },
  {
    fx: 'velocity',
    weight: 3,
    re: /^(?:rush.*|run(?:ning)?|fast(?:er|est)?|speed.*|sprint.*|drift.*|drive|driving|accelerat.*|throttle|pedal|engine|motor|exhaust|asphalt|freeway|highway|autobahn|lambo.*|ferrari|porsche|benz|coupe|turbo|nitro|supersonic|sonic|rocket|missile|jet|plane|fly(?:ing)?|flight|takeoff|wings|skydiv.*|freefall|falling|wind(?:s|y)?|breeze|vortex|cyclone|runaway|escape.*|chase|space|sky|orbit.*|planet.*|meteor.*|comet(?:s)?|supernova|portal|warp|cosmos|cosmic|galax.*|univers.*|weightless|levitat.*|neon|night|tonight|midnight|city|street(?:s)?|skyline|скорост.*|быстр.*|разгон.*|бег(?:у|и|им|ут)|убег.*|побег|погон.*|мчу.*|мчит.*|дрифт.*|гонк.*|газ(?:у|ом)?|педал.*|рул[ьяем]|мотор.*|движок|двигател.*|выхлоп.*|фар[ыах]|асфальт.*|шоссе|трасс[аыуе]|мкад|спорткар.*|тачк[аиуе]|ламб.*|феррари|порш(?:е)?|мерин|бумер|бэх[аиу]|турбо|нитро|ракет.*|самолет.*|взлет.*|высот[аыуе]|лечу|лет(?:ит|им|еть)|улет.*|полет.*|пад(?:аю|аешь|ает|ение)|свободн.*|ветер|ветр.*|вихр.*|сквозняк|крыль.*|неб[оауе]|небес.*|невесом.*|космос.*|космич.*|орбит.*|планет.*|метеор.*|комет.*|сверхнов.*|портал.*|галактик.*|вселенн.*|неон.*|огни|огнях|огней|ноч[ьию]|полноч.*|город.*|улиц.*)$/u,
  },
  {
    fx: 'heartbeat',
    weight: 3,
    re: /^(?:love(?:r|rs|d|s)?|loving|adore|heart(?:s|beat|ache)?|beating|pulse|soul(?:s|mate)?|kiss(?:es|ed|ing)?|lips|touch(?:es|ed|ing)?|embrace.*|caress.*|warm(?:th)?|tender.*|passion.*|desire|longing|yearn.*|jealous.*|loyal.*|promise(?:s|d)?|vow(?:s)?|darling|baby|sweetheart|crush|affection|devotion|alive|hurt(?:s|ing)?|ache|pain|forever|люб(?:лю|овь|ви|овью|ишь|ит|им.*)|влюблен.*|обожа.*|коха.*|сердц[еау].*|биени.*|пульс.*|душ[аиеуой]|поцелу.*|целу.*|губ(?:ы|ам|ами|ах)|прикосн.*|коснут.*|объяти.*|обним.*|тепл[оаыей].*|согре.*|нежн.*|ласк.*|страст.*|желан.*|ревн.*|верн(?:ый|ая|ость)|обеща.*|клятв.*|скуча.*|тоск[аиуеой]|печал.*|груст.*|страда.*|боль(?:но|и|ью)?|жив(?:ой|ая|ые)|родн(?:ая|ой|ые)|малыш|навсегда|amor|corazon|amour|coeur|liebe|herz)$/u,
  },
  {
    fx: 'impact',
    weight: 3.1,
    re: /^(?:boom|bang|slam.*|smash.*|crash.*|crush.*|wreck.*|destroy.*|hit(?:s|ting)?|punch.*|fist(?:s)?|knockout|explod.*|explosion|detonat.*|grenade(?:s)?|bomb(?:s)?|nuke|blast.*|thunder.*|bass|beat(?:s)?|drop|subwoofer|808(?:s)?|jump(?:ing)?|bounce|bouncing|vibe(?:s)?|dance|dancing|mosh(?:pit)?|party|loud(?:er|est)?|power(?:ful)?|force|titan.*|giant|empire|legend.*|victory|triumph|champion|взрыв.*|взорв.*|детонац.*|гранат.*|бомб[аыуе].*|гром(?:а|ом|у)?|грохот.*|раскат.*|басс.*|бас(?:ы|ом|а)?|сабвуфер|808|бит(?:ы|ом|а)?|дроп|кача.*|слэм|мошпит|прыг.*|вайб.*|танц.*|тус[ао].*|удар.*|кулак.*|нокаут|круш.*|разнес.*|снесу|громк.*|громче|мощ[ьи].*|сил[аыуеой]|импери.*|чемпион.*|легенд.*|побед.*|триумф.*|титан.*)$/u,
  },
]

const BIGRAM_RULES: readonly [RegExp, RegExp, WordFx][] = [
  [/^(?:double|lean|purple|styrofoam|dirty)$/u, /^(?:cup|cups|drank|sprite|soda)$/u, 'intox'],
  [/^(?:broken|shattered|bleeding|torn|разбит.*|осколк.*)$/u, /^(?:heart.*|soul.*|сердц.*|душ.*)$/u, 'fracture'],
  [/^(?:tear|torn|рв.*|разорв.*)$/u, /^(?:apart|на\s*части|клочья)$/u, 'fracture'],
  [/^(?:cold|frozen|icy|ледян.*|холодн.*)$/u, /^(?:heart.*|blood.*|сердц.*|кров.*)$/u, 'frost'],
  [/^(?:slow|слоу)$/u, /^(?:mo|motion|мо)$/u, 'haze'],
  [/^(?:white|бел.*)$/u, /^(?:noise|шум.*)$/u, 'glitch'],
  [/^(?:black|черн.*)$/u, /^(?:hole|дыр.*)$/u, 'phantom'],
  [/^(?:zero|нулев.*)$/u, /^(?:gravity|гравитац.*)$/u, 'velocity'],
  [/^(?:heart|panic|панич.*)$/u, /^(?:attack.*|атак.*)$/u, 'tremor'],
  [/^(?:high|full|top|на\s*полн.*)$/u, /^(?:speed|throttle|скорост.*)$/u, 'velocity'],
  [/^(?:shock|sound|tidal)$/u, /^(?:wave.*)$/u, 'ripple'],
  [/^(?:russian|русск.*)$/u, /^(?:roulette|рулетк.*)$/u, 'ballistic'],
]

// Gate the entire token once before running the anchored suffix rules. Repeating
// Unicode property tables inside 621 alternatives adds many MiB of compiled regexp
// data in Chromium. A dot suffix here only ever sees the validated letter/number run.
const lexicalRun = /^[\p{L}\p{N}]+$/u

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
  if (clean.length < 2 || !lexicalRun.test(clean)) return undefined
  for (const rule of SEMANTIC_RULES) {
    if (rule.re.test(clean)) return rule.fx
  }
  return undefined
}

function classifyWithWeight(rawWord: string): { fx: WordFx; weight: number } | undefined {
  const clean = normalizeToken(rawWord)
  if (clean.length < 2 || !lexicalRun.test(clean)) return undefined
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
      if (!lexicalRun.test(a) || !lexicalRun.test(b)) continue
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
      if (hit.fx === 'teardrop' && normalizeToken(raw) === 'плачу' &&
        paymentContext(normalizeToken(tokens[wi - 1] ?? ''), next1)) continue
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

const analysisByLines = new WeakMap<LyricsLine[], LyricsAnalysis>()

/** The particle picker and the lyric panel receive the same immutable query rows. */
export function analysisFor(lines: LyricsLine[]) {
  let analysis = analysisByLines.get(lines)
  if (!analysis) {
    analysis = analyzeLyricsOffline(lines)
    analysisByLines.set(lines, analysis)
  }
  return analysis
}

export function describeLyricsMethod(
  lyrics: Lyrics | null | undefined,
  effectsEnabled: boolean,
  fromVk: boolean,
): LyricsMethodInfo {
  const cr = lyrics?.credits ?? ''
  let sourceLabel = 'ВКонтакте'
  if (lyrics?.source === 'spotify' || cr.includes('Spotify')) sourceLabel = 'Spotify'
  else if (lyrics?.source === 'netease' || cr.includes('NetEase')) sourceLabel = 'NetEase'
  else if (lyrics?.source === 'lrclib' || cr.includes('LRCLIB')) sourceLabel = 'LRCLIB'
  else if (lyrics?.source === 'kugou' || cr.includes('Kugou')) sourceLabel = 'Kugou'
  else if (lyrics?.source === 'qq' || cr.includes('QQ')) sourceLabel = 'QQ Music'
  else if (lyrics?.source === 'genius' || cr.includes('Genius')) sourceLabel = 'Genius'
  else if (lyrics?.source === 'ovh' || cr.includes('Lyrics.ovh')) sourceLabel = 'Lyrics.ovh'
  else if (lyrics?.source === 'vk' || fromVk || cr.includes('ВКонтакте')) sourceLabel = 'ВКонтакте'

  const hasWords = !!lyrics?.lines.some((l) => l.words && l.words.length > 0)
  const syncLabel = hasWords ? 'По словам' : lyrics?.synced ? 'По строкам' : 'Без таймингов'
  const fxLabel = effectsEnabled ? 'Кинематограф' : 'Без эффектов'

  return { sourceLabel, syncLabel, fxLabel }
}

export type ConcreteParticleStyle = (typeof PARTICLE_SCENES)[number]

const palettes: Record<TrackMood | 'instrumental', readonly ConcreteParticleStyle[]> = {
  energetic: ['embers', 'meteors', 'tide'],
  intimate: ['rain', 'petals', 'fireflies'],
  nocturnal: ['stars', 'constellations', 'snow'],
  luminous: ['bokeh', 'aurora', 'orbits'],
  instrumental: ['mist', 'aurora', 'tide'],
}

/** Stable for the whole track and across restarts. Manual choices always win. */
export function resolveParticleStyle(
  style: 'auto' | ConcreteParticleStyle,
  mood?: TrackMood | null,
  instrumental?: boolean,
  trackKey?: string,
): ConcreteParticleStyle {
  if (style !== 'auto') return style
  const choices = palettes[instrumental ? 'instrumental' : mood ?? 'luminous']
  let hash = 0
  if (trackKey) {
    for (let i = 0; i < trackKey.length; i++) hash = (Math.imul(hash, 31) + trackKey.charCodeAt(i)) >>> 0
  }
  return choices[hash % choices.length]!
}
