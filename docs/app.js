(() => {
  const VIEWS = {
    vk: {
      hue: '#3b82f6',
      src: 'screenshots/home.png',
      alt: 'Alcyrel — VK Музыка: VK Микс, недавнее и Моя музыка',
      title: 'VK Музыка',
      lead: 'Бесконечный VK Микс, «Моя музыка», плейлисты и музыка друзей без лишних вкладок браузера.',
      points: [
        'Автосинхронизация при возврате в окно — треки с телефона сразу появляются в списке',
        'Поиск внутри библиотеки и по всему каталогу VK Музыки',
        'Трансляция текущего трека в статус VK и отправка треков друзьям',
      ],
    },
    sc: {
      hue: '#f97316',
      src: 'screenshots/soundcloud.png',
      alt: 'Alcyrel — SoundCloud: живая волна Для вас и подборки',
      title: 'SoundCloud',
      lead: 'Живая обновляемая волна «Для вас», лента подписок, лайки и комментарии прямо на волне трека.',
      points: [
        'Персональная волна похожих треков с кнопкой «Обновить»',
        'Лайки, плейлисты и профили артистов с репостами',
        'Комментарии слушателей отображаются прямо над аудиоволной',
      ],
    },
    spotify: {
      hue: '#22c55e',
      src: 'screenshots/spotify.png',
      alt: 'Alcyrel — Spotify: Миксы дня, Открытия недели и подборки',
      title: 'Spotify',
      lead: '«Миксы дня», «Открытия недели», альбомы и любимые треки в одном интерфейсе с остальными площадками.',
      points: [
        'Общая очередь с VK, SoundCloud и YouTube и единые горячие клавиши',
        'Быстрый доступ к любимым трекам, альбомам и плейлистам',
        'Автоматическая подстройка цветовой палитры под обложку трека',
      ],
    },
    youtube: {
      hue: '#ef4444',
      src: 'screenshots/youtube.png',
      alt: 'Alcyrel — YouTube: музыкальные видео, клипы и категории',
      title: 'YouTube',
      lead: 'Клипы, категории, «Смотреть позже» и история — с расширенным плеером без обрезки кадра.',
      points: [
        'Режим «Только звук» по клавише A — для фонового прослушивания без видео',
        'Субтитры, компактная очередь справа снизу и плавный фулскрин',
        'Резервный встроенный плеер, если YouTube просит проверку на бота',
      ],
    },
    queue: {
      hue: '#d99a78',
      src: 'screenshots/nowplaying.png',
      alt: 'Alcyrel — полноэкранный плеер и общая очередь воспроизведения',
      title: 'Общая очередь и караоке',
      lead: 'Смешивайте треки с разных площадок, сохраняйте очереди как свои плейлисты и пойте с пословным караоке.',
      points: [
        'Поиск по очереди, перетаскивание и повтор выбранного фрагмента',
        'Живые тексты с подсветкой слов, сдвигом тайминга и частицами',
        'Обводка Play/Pause мягко реагирует на ритм и мелодию трека',
      ],
    },
    eq: {
      hue: '#f0607c',
      src: 'screenshots/equalizer.png',
      alt: 'Alcyrel — 10-полосный эквалайзер с живым спектром',
      title: '10-полосный эквалайзер',
      lead: 'Настройте звучание под наушники или колонки: от готовых пресетов до собственной кривой.',
      points: [
        'Бас, чистота вокала, стереоширина, пространство и живой спектр частот',
        'Автоматическая защита от перегруза и выравнивание громкости сервисов',
        'Открывается из любого места плеера по клавише E',
      ],
    },
  }

  const shell = document.getElementById('showcase')
  const img = document.getElementById('showcase-img')
  const titleEl = document.getElementById('showcase-title')
  const leadEl = document.getElementById('showcase-lead')
  const pointsEl = document.getElementById('showcase-points')
  const tabs = Array.from(document.querySelectorAll('[role="tab"][data-view]'))

  const CHECK_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'

  function selectView(key) {
    const view = VIEWS[key]
    if (!view || !shell || !img || !titleEl || !leadEl || !pointsEl) return
    shell.style.setProperty('--stage-hue', view.hue)
    tabs.forEach((btn) => {
      const active = btn.dataset.view === key
      btn.setAttribute('aria-selected', String(active))
      btn.tabIndex = active ? 0 : -1
    })
    img.classList.add('isSwapping')
    const pre = new Image()
    pre.onload = () => {
      img.src = view.src
      img.alt = view.alt
      img.classList.remove('isSwapping')
    }
    pre.onerror = () => {
      img.src = view.src
      img.alt = view.alt
      img.classList.remove('isSwapping')
    }
    pre.src = view.src

    titleEl.textContent = view.title
    leadEl.textContent = view.lead
    pointsEl.innerHTML = view.points
      .map((text) => `<li>${CHECK_SVG}<span>${text}</span></li>`)
      .join('')
  }

  tabs.forEach((btn, idx) => {
    btn.addEventListener('click', () => selectView(btn.dataset.view))
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      e.preventDefault()
      const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]
      selectView(next.dataset.view)
      next.focus()
    })
  })

  // Dynamically hydrate latest Windows installer link, version, and file size from GitHub Releases.
  async function loadLatestRelease() {
    try {
      const res = await fetch('https://api.github.com/repos/propanesmoker123/alcyrel/releases/latest', {
        headers: { Accept: 'application/vnd.github+json' },
      })
      if (!res.ok) return
      const data = await res.json()
      const asset = Array.isArray(data.assets)
        ? data.assets.find((a) => typeof a.name === 'string' && /setup\.exe$/i.test(a.name))
        : null
      if (!asset?.browser_download_url) return

      const version = String(data.tag_name || '').replace(/^v/i, '') || '0.4.2'
      const mb = asset.size ? `${(asset.size / (1024 * 1024)).toFixed(1)} МБ` : '4.1 МБ'

      document.querySelectorAll('[data-download-exe]').forEach((el) => {
        el.setAttribute('href', asset.browser_download_url)
      })
      document.querySelectorAll('[data-release-version]').forEach((el) => {
        el.textContent = `v${version}`
      })
      document.querySelectorAll('[data-release-size]').forEach((el) => {
        el.textContent = mb
      })
    } catch {
      // Fallback links to v0.4.2 stay intact when offline or rate-limited.
    }
  }

  loadLatestRelease()
})()
