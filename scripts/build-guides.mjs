// Run node scripts/build-guides.mjs after changing the copy or shared site markup.
// GitHub Pages serves the generated HTML directly, including without JavaScript.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const docs = new URL('../docs/', import.meta.url)
const home = readFileSync(new URL('index.html', docs), 'utf8').replaceAll('\r\n', '\n')
const bridge = 'https://chromewebstore.google.com/detail/jlpjgmlhbphfaicpehpkeonpemkkdjih'
const guides = [
  {
    slug: 'vk-music', name: 'VK Музыка', icon: 'vk', image: 'home', accent: '#489bff',
    title: 'Плеер VK Музыки для Windows 10 и 11 — Alcyrel',
    description: 'Подключите VK Музыку к Alcyrel на ПК. Найдите сохранённые треки, включите VK Микс и узнайте, как показывать текущую песню в статусе ВКонтакте.',
    heading: 'VK&nbsp;Музыка',
    lead: 'Слушайте свою музыку из ВКонтакте на компьютере. Начните с плейлиста друга или включите VK Микс, когда хочется услышать что-то новое.',
    alt: 'Главная VK Музыки в Alcyrel с VK Миксом, недавними треками и разделом «Моя музыка»',
    setup: 'Как подключить VK Музыку',
    steps: [
      ['Войдите в VK', 'Установите Alcyrel и откройте «Настройки» → «Аккаунты». Нажмите «Войти» рядом с VK Музыкой. Выберите тот же аккаунт, в котором слушаете музыку на телефоне.'],
      ['Откройте свою библиотеку', 'Выберите VK на панели слева и перейдите в «Моя музыка». Здесь появятся сохранённые песни. За готовыми подборками загляните в «Плейлисты», за рекомендациями — в «Для вас».'],
      ['Добавьте трек друга', 'Откройте «Друзья» и выберите человека, который открыл доступ к музыке. В меню понравившейся песни нажмите «Играть следующим». Текущий трек доиграет до конца.']
    ],
    question: 'Как показать песню в статусе VK?',
    tip: 'В «Настройках» откройте «Плеер и остров». В разделе «Воспроизведение» включите «Транслировать трек в статус VK». Чтобы перестать показывать музыку в профиле, выключите этот же переключатель.',
    note: 'Статус показывает название композиции. Для синхронного прослушивания откройте «Слушать вместе» и отправьте другу код комнаты.'
  },
  {
    slug: 'soundcloud', name: 'SoundCloud', icon: 'sc', image: 'soundcloud', accent: '#ff8644',
    title: 'SoundCloud на ПК — плеер Alcyrel для Windows',
    description: 'Слушайте SoundCloud в Alcyrel для Windows. Подключите аккаунт, обновите волну «Для вас» и настройте комментарии с привязкой к моменту трека.',
    heading: 'SoundCloud',
    lead: 'Соберите в одной очереди новые релизы из ленты, любимые ремиксы и треки с других площадок. Комментарии появятся прямо на звуковой волне.',
    alt: 'Раздел SoundCloud в Alcyrel с персональной волной «Для вас» и подборками музыки',
    setup: 'Как настроить SoundCloud',
    steps: [
      ['Подключите аккаунт', 'Откройте в Alcyrel «Настройки» → «Аккаунты» и нажмите «Войти» в строке SoundCloud. После входа выберите оранжевый значок SoundCloud на панели слева.'],
      ['Найдите свежие релизы', 'Откройте «Ленту», чтобы посмотреть публикации и репосты артистов, на которых вы подписаны. Для персональных рекомендаций выберите «Для вас». Нажмите «Обновить», чтобы сменить подборку.'],
      ['Сохраните находку', 'Нажмите на сердечко у трека, чтобы вернуться к нему в разделе «Лайки». Если хотите послушать его в конце текущей подборки, откройте меню трека и выберите «В конец очереди».']
    ],
    question: 'Как включить комментарии на волне?',
    tip: 'В «Настройках» откройте «Оформление» и включите «Комментарии на волне». Запустите трек из SoundCloud, под которым слушатели оставили комментарии с отметками времени.',
    note: 'Если хотите видеть только форму звуковой волны, отключите эту опцию. Сохранённые треки и подписки останутся на месте.'
  },
  {
    slug: 'spotify', name: 'Spotify', icon: 'spotify', image: 'spotify', accent: '#40d993',
    title: 'Spotify для Windows — как слушать музыку в Alcyrel',
    description: 'Откройте плейлисты Spotify в Alcyrel на ПК. Узнайте, где найти любимые треки и альбомы, добавить музыку из других сервисов и сохранить общую очередь.',
    heading: 'Spotify',
    lead: 'Начните день с микса Spotify и добавьте к нему песни из VK Музыки или SoundCloud. Подборку из нескольких сервисов можно сохранить в Alcyrel.',
    alt: 'Подборки Spotify и «Миксы дня» в плеере Alcyrel на Windows',
    setup: 'Как собрать общий плейлист',
    steps: [
      ['Войдите в Spotify', 'Перейдите в «Настройки» → «Аккаунты» и нажмите «Войти» рядом со Spotify. После авторизации выберите зелёный значок сервиса на панели слева.'],
      ['Выберите музыку', 'Начните с «Любимых треков» или откройте «Альбомы». Если хочется новых песен, загляните в «Для вас». В зависимости от аккаунта там могут быть «Миксы дня» и «Открытия недели».'],
      ['Дополните очередь', 'Запустите трек Spotify. Переключитесь на другую подключённую площадку, найдите песню и выберите «В конец очереди» в меню трека. В очереди можно менять порядок песен мышью.']
    ],
    question: 'Где хранится подборка из разных сервисов?',
    tip: 'Откройте очередь и нажмите «Сохранить очередь в плейлист». Введите название. В следующий раз откройте «Мои плейлисты» в Alcyrel и выберите сохранённую подборку.',
    note: 'Такой плейлист хранится в плеере. Исходные плейлисты Spotify останутся без изменений. Доступность композиций зависит от аккаунта и региона.'
  },
  {
    slug: 'youtube', name: 'YouTube', icon: 'youtube', image: 'youtube', accent: '#ff5c74',
    title: 'YouTube в фоновом режиме на Windows — плеер Alcyrel',
    description: 'Слушайте музыку с YouTube на компьютере в режиме «Только звук». Узнайте, как включить его клавишей A и открыть «Смотреть позже» через Alcyrel Мост.',
    heading: 'Музыка с YouTube',
    lead: 'Начните смотреть концерт, переключитесь на звук и продолжайте работать. К видео можно вернуться той же клавишей.',
    alt: 'Раздел YouTube в Alcyrel с категориями, музыкальными клипами и мини-плеером',
    setup: 'Как слушать YouTube в фоне',
    steps: [
      ['Выберите видео', 'В Alcyrel откройте YouTube на панели слева. Найдите запись концерта через поиск или выберите клип на главной. Для просмотра общедоступных роликов можно начать без входа.'],
      ['Переключитесь на звук', 'Откройте ролик и нажмите кнопку «Только звук» или клавишу <kbd>A</kbd>. Вместо видео останется обложка, а воспроизведение звука продолжится. Теперь можно свернуть окно.'],
      ['Вернитесь к видео', 'Разверните Alcyrel и нажмите <kbd>A</kbd> ещё раз или выберите «Включить видео». Если клавиша печатает букву в поиске, сначала щёлкните за пределами поля ввода.']
    ],
    question: 'Как открыть историю и «Смотреть позже»?',
    tip: `Войдите на youtube.com в Chrome и установите <a href="${bridge}" target="_blank" rel="noopener">расширение «Alcyrel Мост»</a>. В плеере откройте «Настройки» → «Аккаунты» и нажмите «Войти» в строке YouTube. Подтвердите подключение в браузере.`,
    note: 'Когда в настройках появится ваш канал, откройте YouTube и выберите «История» или «Смотреть позже». Если список пуст, проверьте, тот ли профиль выбран в Chrome.'
  }
]

// Reuse the home page's icons, download links, privacy settings and release fallback.
function fragment(pattern) {
  const match = home.match(pattern)
  if (!match) throw new Error('Missing markup in docs/index.html for ' + pattern)
  return match[0]
}

const brand = fragment(/<a class="brand".*?<\/a>/).replace('href="#top"', 'href="/"').replace('в начало', 'на главную')
const actions = fragment(/<div class="actions">[\s\S]*?(?=\n      <button class="menu")/)
const download = fragment(/<a id="hero-download".*?<\/a>/)
const assets = fragment(/<link rel="icon"[\s\S]*?(?=\n\n)/).replaceAll('href="favicon', 'href="/favicon')
const styles = fragment(/<link rel="preconnect"[\s\S]*?<script defer src="release.js"><\/script>/)
  .replace('href="styles.css', 'href="/styles.css').replaceAll('src="', 'src="/')
const footer = fragment(/<footer class="wrap">[\s\S]*?<\/footer>/).replace(/<a class="brand".*?<\/a>/, brand)
const links = fragment(/<nav class="guides"[\s\S]*?<\/nav>/).split('\n')
const symbols = fragment(/<svg class="symbols"[\s\S]*?<\/svg>/)
  .replace(/      <symbol id="i-(\w+)"[\s\S]*?<\/symbol>\n/g, (tag, id) =>
    ['brand', 'github', 'telegram', 'download', 'windows', 'next', 'out', ...guides.map(g => g.icon)].includes(id) ? tag : '')

for (const g of guides) {
  const url = 'https://alcyrel.space/' + g.slug + '/'
  const otherGuides = links.filter(line => !line.includes('href="/' + g.slug + '/"')).join('\n')
  const cover = '/screenshots/' + g.image
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: g.title,
    description: g.description,
    inLanguage: 'ru',
    url,
    image: 'https://alcyrel.space' + cover + '.webp',
    isPartOf: { '@type': 'WebSite', name: 'Alcyrel', url: 'https://alcyrel.space/' },
    breadcrumb: {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Alcyrel', item: 'https://alcyrel.space/' },
        { '@type': 'ListItem', position: 2, name: g.name, item: url }
      ]
    }
  }
  const html = `<!DOCTYPE html>
<!-- Generated by scripts/build-guides.mjs -->
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${g.title}</title>
  <meta name="description" content="${g.description}">
  <link rel="canonical" href="${url}">
  <meta name="theme-color" content="#07070b">
  ${assets}
  <meta property="og:type" content="website">
  <meta property="og:locale" content="ru_RU">
  <meta property="og:site_name" content="Alcyrel">
  <meta property="og:title" content="${g.title}">
  <meta property="og:description" content="${g.description}">
  <meta property="og:url" content="${url}">
  <meta property="og:image" content="https://alcyrel.space${cover}.png">
  <meta property="og:image:alt" content="${g.alt}">
  <meta property="og:image:width" content="2002">
  <meta property="og:image:height" content="1176">
  <meta name="twitter:card" content="summary_large_image">
  ${styles}
  <script type="application/ld+json">
  ${JSON.stringify(schema, null, 2).replaceAll('\n', '\n  ')}
  </script>
</head>
<body class="guide" style="--accent:${g.accent}">
  ${symbols}
  <header class="bar wrap">
    ${brand}
    ${actions}
    </div>
  </header>
  <main>
    <div class="wrap">
      <nav class="crumbs" aria-label="Путь по сайту">
        <a href="/">Alcyrel</a><span aria-hidden="true">/</span>
        <span aria-current="page"><svg class="icon ${g.icon}" aria-hidden="true"><use href="#i-${g.icon}"/></svg>${g.name}</span>
      </nav>
      <section class="guide-hero" aria-labelledby="headline">
        <div>
          <h1 id="headline">${g.heading} <span>для Windows</span></h1>
          <p class="lead">${g.lead}</p>
          ${download}
          <p class="meta">Alcyrel <b>·</b> Windows 10 и 11 (x64) <b>·</b> Бесплатно</p>
        </div>
        <a class="frame" href="${cover}.webp" aria-label="Увеличить скриншот — ${g.name}">
          <img src="${cover}.webp" srcset="${cover}-960.webp 960w, ${cover}.webp 2002w"
            sizes="(max-width: 930px) 90vw, min(620px, 48vw)" width="2002" height="1176" fetchpriority="high"
            alt="${g.alt}">
        </a>
      </section>
      <section class="guide-steps install" aria-labelledby="setup">
        <h2 id="setup">${g.setup}</h2>
        <ol>
${g.steps.map(([title, copy]) => `          <li>
            <h3>${title}</h3>
            <p>${copy}</p>
          </li>`).join('\n')}
        </ol>
      </section>
      <section class="guide-tip" aria-labelledby="tip">
        <h2 id="tip">${g.question}</h2>
        <div>
          <p>${g.tip}</p>
          <p>${g.note}</p>
        </div>
      </section>
      <section class="related" aria-labelledby="related">
        <h2 id="related">Другие площадки в Alcyrel</h2>
        ${otherGuides}
      </section>
    </div>
  </main>
  ${footer}
</body>
</html>
`
  const dir = new URL(g.slug + '/', docs)
  const file = new URL('index.html', dir)
  if (process.argv.includes('--check')) {
    if (readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== html) {
      throw new Error('Regenerate ' + g.slug + ' with node scripts/build-guides.mjs')
    }
  } else {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, html)
  }
}
