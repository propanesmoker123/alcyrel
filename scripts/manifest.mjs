// Builds latest.json for the Tauri updater (static GitHub Releases endpoint).

/** "https://github.com/<owner>/<repo>/releases/latest/download/latest.json" → "<owner>/<repo>" */
export function repoFromEndpoint(endpoint) {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/latest\/download\/latest\.json$/.exec(endpoint)
  if (!m) throw new Error(`Updater endpoint is not a GitHub release URL: ${endpoint}`)
  return `${m[1]}/${m[2]}`
}

export function buildManifest({ version, notes, pubDate, repo, file, signature }) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || file !== `Alcyrel_${version}_x64-setup.exe`) {
    throw new Error('Expected the matching Alcyrel x64 NSIS installer')
  }
  if (typeof signature !== 'string' || !signature.trim()) throw new Error('Missing installer signature')
  return {
    version,
    notes,
    pub_date: pubDate.toISOString(),
    platforms: {
      'windows-x86_64': {
        signature: signature.trim(),
        url: `https://github.com/${repo}/releases/download/v${version}/${file}`,
      },
    },
  }
}
