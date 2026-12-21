(() => {
  const $ = selector => document.querySelector(selector)
  const $$ = selector => [...document.querySelectorAll(selector)]
  const root = document.documentElement
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const lite = $('#lite')
  const compact = matchMedia('(max-width: 760px)')
  const motion = () => !reduced.matches && !root.classList.contains('lite')

  const menu = $('.menu')
  const setMenu = open => menu.setAttribute('aria-expanded', open)
  menu.addEventListener('click', event => {
    const open = menu.getAttribute('aria-expanded') !== 'true'
    setMenu(open)
    if (open && event.detail === 0) $('#links a').focus()
  })
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) setMenu(false)
  })
  document.addEventListener('focusin', event => {
    if (!event.target.closest('#links, .menu')) setMenu(false)
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
      setMenu(false)
      menu.focus()
    }
  })

  // Paint the filaments once at each size. Only the canvas layer itself moves.
  function drawRibbons(canvas) {
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (!width || !height) {
      canvas.width = canvas.height = 0
      return
    }
    const ratio = Math.min(devicePixelRatio, 2, 3000 / width)
    canvas.width = width * ratio
    canvas.height = height * ratio
    const ctx = canvas.getContext('2d')
    const footer = canvas.parentElement.classList.contains('final')
    ctx.scale(canvas.width / 1440, canvas.height / 780)
    ctx.globalCompositeOperation = 'lighter'
    ctx.lineCap = 'round'
    const gradient = ctx.createLinearGradient(0, 0, 1440, 0)
    gradient.addColorStop(0, '#ff9971')
    gradient.addColorStop(.11, '#ffb379')
    gradient.addColorStop(.25, '#ff7854')
    gradient.addColorStop(.37, 'transparent')
    gradient.addColorStop(.60, 'transparent')
    const heroLight = canvas.closest('.hero')
    gradient.addColorStop(.77, heroLight ? '#638cfb' : '#fb644b')
    gradient.addColorStop(.9, heroLight ? '#85b3ff' : '#ff946f')
    gradient.addColorStop(1, heroLight ? '#a9dbff' : '#ff9caf')
    ctx.strokeStyle = gradient

    function thread(t, back) {
      ctx.beginPath()
      if (back) {
        ctx.moveTo(-2, 410 + 105 * t)
        ctx.bezierCurveTo(150, 492 - 235 * t, 208, 178 + 140 * t, 452, 387 + 48 * t)
        ctx.lineTo(565, 484)
        ctx.moveTo(800, 598)
        ctx.lineTo(960, 475)
        ctx.bezierCurveTo(1180, 144 + 170 * t, 1310, 420 - 205 * t, 1442, 431 + 84 * t)
      } else {
        ctx.moveTo(-2, 157 + 254 * t)
        ctx.bezierCurveTo(178, 200 + 58 * t, 128, 422 - 154 * t, 426, 363 + 70 * t)
        ctx.quadraticCurveTo(521, 344 + 141 * t, 613, 443)
        ctx.moveTo(825, 458)
        ctx.lineTo(982, 421)
        ctx.bezierCurveTo(1260, 360 + 12 * t, 1280, 405 - 310 * t, 1442, 154 + 267 * t)
      }
      ctx.stroke()
    }
    for (const back of [true, false]) {
      for (let i = 0; i <= 120; i++) {
        const f = i / 120
        const t = back ? f : Math.pow(f, 1.7)
        ctx.globalAlpha = (back ? .092 : .21) * (.76 + .24 * Math.cos(i * 1.66)) * (1 - .7 * f)
        ctx.lineWidth = i % 5 === 0 ? 1.25 : .72
        thread(t, back)
      }
      for (let i = 1; i <= 14; i++) {
        ctx.globalAlpha = (back ? .014 : .025) / Math.sqrt(i)
        ctx.lineWidth = i * i * .8
        thread(.04, back)
      }
    }
    if (!footer && motion()) {
      for (let i = 0; i < 390; i++) {
        const x = Math.random() * 1440
        const y = Math.random() * 680 + 35
        const r = Math.random() * 1.15
        ctx.globalAlpha = Math.random() * .65 * Math.min(1, Math.abs(x - 720) / 400) * Math.sin((y - 35) / 680 * Math.PI)
        ctx.fillStyle = heroLight && x > 720 ? '#cee6ff' : '#ffc998'
        ctx.beginPath()
        ctx.arc(x, y, r, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  }

  const canvases = $$('.ribbons')
  const resizeArt = new ResizeObserver(entries => entries.forEach(({ target }) => drawRibbons(target)))
  canvases.forEach(canvas => resizeArt.observe(canvas))
  for (let i = 0; i < 28; i++) {
    const particle = document.createElement('i')
    particle.style.left = Math.random() * 100 + '%'
    particle.style.top = (18 + Math.random() * 62) + '%'
    particle.style.animationDelay = Math.random() * -14 + 's'
    particle.style.animationDuration = 7 + Math.random() * 7 + 's'
    $('.dust').append(particle)
  }

  // Ease toward the pointer and shed perspective as the window scrolls into view.
  const hero = $('.hero')
  const player = $('.hero-window')
  let pointerX = 0, pointerY = 0
  let tilt = 5, turn = 0, frame = 0
  function movePlayer() {
    frame = 0
    const depth = Math.max(0, 1 - scrollY / Math.min(440, innerHeight * .5))
    const x = Math.min(6, 3.5 - pointerY * 4) * depth
    const y = pointerX * 5 * depth
    tilt += (x - tilt) * .115
    turn += (y - turn) * .115
    if (Math.abs(x - tilt) + Math.abs(y - turn) < .01) {
      tilt = x
      turn = y
    } else requestMove()
    player.style.transform = tilt || turn ? 'rotateX(' + tilt + 'deg) rotateY(' + turn + 'deg)' : 'none'
  }
  function requestMove() {
    if (!frame && !compact.matches && motion() && !hero.classList.contains('offscreen')) frame = requestAnimationFrame(movePlayer)
  }
  function resetPointer() {
    pointerX = pointerY = 0
    requestMove()
  }
  hero.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || !motion()) return
    pointerX = 2 * event.clientX / innerWidth - 1
    pointerY = 2 * event.clientY / innerHeight - 1
    requestMove()
  })
  hero.addEventListener('pointerleave', resetPointer)
  window.addEventListener('scroll', requestMove, { passive: true })
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      entry.target.classList.toggle('offscreen', !entry.isIntersecting)
      if (entry.target === hero && entry.isIntersecting) requestMove()
    }
  })
  for (const section of [hero, $('.island-stage'), $('.final')]) observer.observe(section)

  function updateMotion() {
    cancelAnimationFrame(frame)
    frame = 0
    player.style.removeProperty('transform')
    canvases.forEach(drawRibbons)
    resetPointer()
  }
  lite.addEventListener('click', () => {
    lite.setAttribute('aria-checked', root.classList.toggle('lite'))
    updateMotion()
  })
  reduced.addEventListener('change', updateMotion)
  compact.addEventListener('change', updateMotion)

  const tabs = $$('[role=tab]')
  const views = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')))
  let selected = 0
  function select(index, focus = false) {
    selected = (index + tabs.length) % tabs.length
    tabs.forEach((tab, i) => {
      const current = i === selected
      tab.setAttribute('aria-selected', current)
      tab.tabIndex = current ? 0 : -1
      views[i].inert = !current
    })
    $('#current').textContent = String(selected + 1).padStart(2, '0')
    if (focus) tabs[selected].focus({ preventScroll: true })
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(i))
    tab.addEventListener('keydown', event => {
      const index = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key]
      if (index === undefined) return
      event.preventDefault()
      select(index, true)
    })
  })
  $('.gallery-controls .prev').addEventListener('click', () => select(selected - 1))
  $('.gallery-controls .next').addEventListener('click', () => select(selected + 1))

  const panels = $('.panels')
  let start
  panels.addEventListener('touchstart', event => {
    start = event.touches.length === 1 ? event.touches[0] : null
  }, { passive: true })
  panels.addEventListener('touchend', event => {
    if (!start) return
    const dx = event.changedTouches[0].clientX - start.clientX
    const dy = event.changedTouches[0].clientY - start.clientY
    start = null
    if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.35) {
      if (event.cancelable) event.preventDefault()
      select(selected + (dx < 0 ? 1 : -1))
    }
  }, { passive: false })

  const dialog = $('dialog')
  const viewport = $('dialog .viewport')
  $$('.frame').forEach(button => button.addEventListener('click', () => {
    const source = button.querySelector('img')
    const width = source.naturalWidth || Number(source.getAttribute('width'))
    const height = source.naturalHeight || Number(source.getAttribute('height'))
    dialog.style.setProperty('--original-width', width + 'px')
    dialog.style.setProperty('--ratio', width / height)
    viewport.replaceChildren(source.cloneNode())
    dialog.showModal()
  }))
  function setZoom(x = .5, y = .5) {
    const zoomed = viewport.classList.toggle('zoomed')
    $('#zoom').setAttribute('aria-pressed', zoomed)
    if (zoomed) {
      viewport.scrollLeft = viewport.scrollWidth * x - viewport.clientWidth / 2
      viewport.scrollTop = viewport.scrollHeight * y - viewport.clientHeight / 2
      viewport.focus({ preventScroll: true })
    }
  }
  $('#zoom').addEventListener('click', () => setZoom())
  $('#close').addEventListener('click', () => dialog.close())
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close()
    if (event.target.tagName === 'IMG') {
      setZoom(event.offsetX / event.target.clientWidth, event.offsetY / event.target.clientHeight)
    }
  })
  dialog.addEventListener('close', () => {
    viewport.classList.remove('zoomed')
    $('#zoom').setAttribute('aria-pressed', 'false')
    viewport.replaceChildren()
  })

  // Visual Island demo. Covers are details of the existing screenshots.
  const island = $('.island')
  const toggle = $('.island-toggle')
  const transport = $('#transport')
  let pinned = false
  let hoverTimer
  function expand(open) {
    island.classList.toggle('open', open)
    toggle.setAttribute('aria-expanded', open)
    toggle.setAttribute('aria-label', pinned ? 'Свернуть Остров' : open ? 'Закрепить Остров' : 'Развернуть Остров')
    transport.inert = !open
  }
  island.addEventListener('pointerenter', event => {
    if (event.pointerType === 'mouse' && !pinned) {
      hoverTimer = setTimeout(() => expand(true), 90)
    }
  })
  island.addEventListener('pointerleave', () => {
    clearTimeout(hoverTimer)
    if (!pinned && !island.matches(':focus-within')) expand(false)
  })
  island.addEventListener('click', event => {
    if (event.target.closest('#transport')) return
    clearTimeout(hoverTimer)
    pinned = !pinned
    expand(pinned)
  })
  function collapse() {
    clearTimeout(hoverTimer)
    pinned = false
    expand(false)
  }
  document.addEventListener('pointerdown', event => {
    if (!island.contains(event.target)) collapse()
  })
  island.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      toggle.focus()
      collapse()
    }
  })
  island.addEventListener('focusout', event => {
    if (!island.contains(event.relatedTarget)) collapse()
  })

  // Cover rectangles (left, top, side) in the original PNGs.
  const lyrics = $('.hero-window img')
  const vk = $('#view-vk img')
  const tracks = [
    ['Hennessy & Sailor Moon', 'Yung Lean feat. Bladee', lyrics, 510, 182, 520],
    ['лиминальность', 'умрувмае, whoisnewell', vk, 1692, 89, 134],
    ['письмо', 'tewiq', vk, 334, 393, 46]
  ]
  let track = 0
  const wave = $('.wave')
  function showTrack(index) {
    track = (index + tracks.length) % tracks.length
    const [title, artist, image, left, top, side] = tracks[track]
    const width = Number(image.getAttribute('width'))
    const height = Number(image.getAttribute('height'))
    const x = 100 * left / (width - side)
    const y = 100 * top / (height - side)
    $('.track strong').textContent = title
    $('.track span').textContent = artist
    $('#track-status').textContent = title + ' — ' + artist
    $('.cover').style.background = `url("${image.src}") ${x}% ${y}% / ${100 * width / side}% auto no-repeat`
    const bars = Array.from({length: 68}, (_, i) => {
      const h = Math.round(2 + Math.random() * 9)
      return 'M' + (i * 4 + 1) + ' ' + (11 - h) + 'v' + (2 * h)
    }).join('')
    const shape = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 272 22" preserveAspectRatio="none"><path stroke="white" stroke-width="2" d="' + bars + '"/></svg>'
    wave.style.setProperty('--shape', 'url("data:image/svg+xml,' + encodeURIComponent(shape) + '")')
    // The waveform and the compact outline share a single progress cycle.
    for (const animation of island.getAnimations({ subtree: true })) {
      if (animation.animationName === 'progress' || animation.animationName === 'trace') animation.currentTime = 18000
    }
  }
  showTrack(0)
  $('.play').addEventListener('click', event => {
    const paused = island.classList.toggle('paused')
    event.currentTarget.setAttribute('aria-label', paused ? 'Воспроизвести' : 'Пауза')
  })
  $('.island .prev').addEventListener('click', () => showTrack(track - 1))
  $('.island .next').addEventListener('click', () => showTrack(track + 1))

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
