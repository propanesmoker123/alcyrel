// The site works without the counter, including when storage or scripts are blocked.
(() => {
  if (location.origin !== 'https://alcyrel.space') return

  const key = 'alcyrel.analytics.v1'
  const counter = 115622717
  const settings = document.querySelector('[data-privacy]')
  const notice = document.createElement('aside')
  notice.id = 'analytics-choice'
  notice.setAttribute('aria-labelledby', 'analytics-title')
  notice.hidden = true
  notice.innerHTML = `
    <strong id="analytics-title">Статистика сайта</strong>
    <p>Разрешить Яндекс Метрике использовать cookie, чтобы считать посещения и переходы по ссылкам? Запись сеансов отключена.</p>
    <details>
      <summary>Какие данные передаются</summary>
      <p>Яндекс получает адрес страницы, источник перехода, сведения о браузере и устройстве. Статистика помогает понять, откуда приходят посетители и как часто скачивают плеер. <a href="https://yandex.ru/legal/confidential/" target="_blank" rel="noopener noreferrer">Политика Яндекса</a></p>
      <p>Выбор хранится в этом браузере. Изменить его можно через «Настройки cookie» внизу страницы.</p>
    </details>
    <div><button type="button" value="no">Отказаться</button><button type="button" value="yes">Разрешить</button></div>`
  document.body.append(notice)
  settings.hidden = false
  settings.setAttribute('aria-controls', notice.id)

  function readChoice() {
    try { return localStorage.getItem(key) } catch { return null }
  }

  let choice
  function apply(value) {
    const previous = choice
    choice = value
    notice.hidden = choice === 'yes' || choice === 'no'
    settings.setAttribute('aria-expanded', String(!notice.hidden))
    if (choice === previous) return
    if (previous === 'yes') {
      // Unload the third-party script as well, even if it is still downloading.
      window.ym?.(counter, 'destruct')
      location.reload()
    } else if (choice === 'yes') {
      startCounter()
    }
  }

  function startCounter() {
    window.ym = window.ym || function () { (window.ym.a = window.ym.a || []).push(arguments) }
    window.ym.l = Date.now()
    const script = document.createElement('script')
    script.async = true
    script.src = 'https://mc.yandex.ru/metrika/tag.js?id=' + counter
    document.head.append(script)
    window.ym(counter, 'init', {
      ssr: true, webvisor: false, clickmap: false, trackLinks: true, accurateTrackBounce: true,
      url: location.origin + location.pathname,
      referrer: document.referrer.split(/[?#]/)[0]
    })
  }

  settings.addEventListener('click', () => {
    notice.hidden = false
    settings.setAttribute('aria-expanded', 'true')
    notice.querySelector('button').focus({ preventScroll: true })
  })
  for (const button of notice.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const revisiting = choice === 'yes' || choice === 'no'
      try { localStorage.setItem(key, button.value) } catch { /* Use this page only. */ }
      apply(button.value)
      if (revisiting) settings.focus({ preventScroll: true })
    })
  }
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(readChoice())
  })
  window.addEventListener('pageshow', event => {
    if (event.persisted) apply(readChoice())
  })
  apply(readChoice())
})()
