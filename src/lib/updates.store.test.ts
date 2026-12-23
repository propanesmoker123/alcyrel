import { beforeEach, describe, expect, test, vi } from 'vitest'

/** What latest.json says right now (and a check that hangs until let go), and what got installed. */
const feed = { version: '0.2.10', hold: null as Promise<void> | null }
const installed: string[] = []
const closed: string[] = []
const saved = new Map<string, unknown>()
const counters = { checks: 0, failCheck: false, failDownload: false, failInstall: false }
const release = (version: string) => ({
  version,
  currentVersion: '0.2.9',
  body: `notes ${version}`,
  async download() {
    if (counters.failDownload) throw new Error('Rejected by the updater')
  },
  async install() {
    if (counters.failInstall) throw new Error('Installer unavailable')
    installed.push(version)
  },
  close: async () => void closed.push(version),
})

vi.mock('./persist', () => ({
  loadJSON: async (key: string) => saved.get(key) ?? null,
  saveJSON: async (key: string, value: unknown) => { saved.set(key, value) },
}))
vi.mock('./tauri', () => ({ isTauri: () => true }))
vi.mock('./journal', () => ({ journal: () => {} }))
vi.mock('@tauri-apps/plugin-updater', () => ({
  check: async () => {
    counters.checks++
    if (counters.failCheck) throw new Error('Offline')
    const at = feed.version
    if (feed.hold) await feed.hold
    return at ? release(at) : null
  },
}))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: async () => {} }))

const { useUpdates } = await import('./updates')

beforeEach(() => {
  installed.length = 0
  closed.length = 0
  saved.clear()
  Object.assign(counters, { checks: 0, failCheck: false, failDownload: false, failInstall: false })
  feed.version = '0.2.10'
  feed.hold = null
  useUpdates.setState({ phase: 'idle', version: undefined, progress: 0 })
})

describe('the update on offer', () => {
  test('a release that comes out while an older one is on offer replaces it', async () => {
    await useUpdates.getState().check(true)
    expect(useUpdates.getState()).toMatchObject({ phase: 'available', version: '0.2.10' })
    feed.version = '0.2.11'
    await useUpdates.getState().check(false, 0)
    expect(useUpdates.getState()).toMatchObject({ phase: 'available', version: '0.2.11', notes: 'notes 0.2.11' })
  })

  test('a background check that ends while the update downloads leaves the download on screen', async () => {
    await useUpdates.getState().check(true)
    let release!: () => void
    feed.hold = new Promise((r) => (release = r))
    const background = useUpdates.getState().check(false, 0)
    feed.hold = null
    const installing = useUpdates.getState().install()
    await Promise.resolve()
    expect(useUpdates.getState().phase).toBe('downloading')
    release()
    await background
    expect(useUpdates.getState().phase).toBe('downloading')
    await installing
  })

  test('installing takes the newest release, not the one found earlier', async () => {
    await useUpdates.getState().check(true)
    feed.version = '0.2.12'
    await useUpdates.getState().install()
    expect(installed).toEqual(['0.2.12'])
  })
})

describe('authoritative feed and transitions', () => {
  test.each(['0.2.9', 'v0.2.9+repacked', '0.2.9-rc.1', '0.2.8', '0.2', 'invalid'])('does not offer %s over this installation', async (candidate) => {
    feed.version = candidate
    await useUpdates.getState().check(true)
    expect(useUpdates.getState().phase).not.toBe('available')
    expect(closed).toEqual([candidate])
  })

  test('a withdrawn release disappears without installing a stale handle', async () => {
    await useUpdates.getState().check(true)
    feed.version = ''
    await useUpdates.getState().install()
    expect(useUpdates.getState()).toMatchObject({ phase: 'none', version: undefined, notes: undefined })
    expect(installed).toEqual([])
    expect(saved.get('whats-new')).toBeFalsy()
    expect(closed).toEqual(['0.2.10'])
  })

  test('the periodic check also removes a withdrawn offer', async () => {
    await useUpdates.getState().check(true)
    feed.version = ''
    await useUpdates.getState().check(false, 0)
    expect(useUpdates.getState().phase).toBe('none')
  })

  test.each(['failCheck', 'failDownload', 'failInstall'] as const)('%s cannot produce a false success note', async (failure) => {
    await useUpdates.getState().check(true)
    counters[failure] = true
    await useUpdates.getState().install()
    expect(useUpdates.getState().phase).toBe('error')
    expect(installed).toEqual([])
    expect(saved.get('whats-new')).toBeFalsy()
    counters[failure] = false
    await useUpdates.getState().check(true)
    await useUpdates.getState().install()
    expect(installed).toEqual(['0.2.10'])
    expect(saved.get('whats-new')).toMatchObject({ version: '0.2.10' })
  })

  test('overlapping checks and install clicks share work and release native resources', async () => {
    await Promise.all([useUpdates.getState().check(true), useUpdates.getState().check(true)])
    await Promise.all([useUpdates.getState().install(), useUpdates.getState().install()])
    expect(counters.checks).toBe(2)
    expect(installed).toEqual(['0.2.10'])
    expect(closed).toEqual(['0.2.10', '0.2.10'])
  })

  test('dismissal survives restart for this version only, without disabling manual installation', async () => {
    await useUpdates.getState().check(true)
    await useUpdates.getState().dismiss()
    useUpdates.setState({ phase: 'idle', version: undefined, dismissed: false })
    feed.version = 'v0.2.10+metadata'
    await useUpdates.getState().check(true)
    expect(useUpdates.getState()).toMatchObject({ phase: 'available', dismissed: true })
    feed.version = '0.2.11'
    await useUpdates.getState().check(true)
    expect(useUpdates.getState()).toMatchObject({ phase: 'available', dismissed: false })
  })

  test('manual check joining a failing background check shows checking spinner and surfaces the error', async () => {
    let rejectCheck!: () => void
    feed.hold = new Promise<void>((_, reject) => { rejectCheck = () => reject(new Error('Offline')) })
    const background = useUpdates.getState().check(false, 0)
    expect(useUpdates.getState().phase).toBe('idle')
    const manual = useUpdates.getState().check(true)
    expect(useUpdates.getState().phase).toBe('checking')
    rejectCheck()
    await Promise.all([background, manual])
    expect(useUpdates.getState().phase).toBe('error')
    expect(useUpdates.getState().error).toBeTruthy()
  })

  test('failed install retains version/notes and allows direct retry without hiding the card', async () => {
    await useUpdates.getState().check(true)
    counters.failDownload = true
    await useUpdates.getState().install()
    expect(useUpdates.getState()).toMatchObject({
      phase: 'error',
      version: '0.2.10',
      notes: 'notes 0.2.10',
      lastErrorDetail: 'Rejected by the updater',
    })
    counters.failDownload = false
    await useUpdates.getState().install()
    expect(installed).toEqual(['0.2.10'])
  })
})
