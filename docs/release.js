(() => {
  // Dynamically hydrate latest Windows installer link, version, and file size from GitHub Releases.
  async function loadLatestRelease() {
    try {
      const res = await fetch('https://api.github.com/repos/propanesmokerx/alcyrel/releases/latest', {
        headers: { Accept: 'application/vnd.github+json' },
      })
      if (!res.ok) return
      const data = await res.json()
      const asset = Array.isArray(data.assets)
        ? data.assets.find((a) => typeof a.name === 'string' && /setup\.exe$/i.test(a.name))
        : null
      if (!asset?.browser_download_url) return

      const version = String(data.tag_name || '').replace(/^v/i, '') || '0.4.6'
      const mb = asset.size ? `${(asset.size / (1024 * 1024)).toFixed(1)} МБ` : '4.2 МБ'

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
      // Fallback links to v0.4.6 stay intact when offline or rate-limited.
    }
  }

  loadLatestRelease()
})()
