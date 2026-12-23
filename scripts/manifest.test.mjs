import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { buildManifest, repoFromEndpoint } from './manifest.mjs'
import { assertVersionsMatch, readProjectVersions, writeReleaseManifest } from './write-manifest.mjs'

describe('buildManifest', () => {
  test('describes the Windows installer for the Tauri updater', () => {
    const m = buildManifest({
      version: '0.2.0',
      notes: 'Остров можно двигать',
      pubDate: new Date('2026-10-06T12:00:00Z'),
      repo: 'someone/nocturne',
      file: 'Alcyrel_0.2.0_x64-setup.exe',
      signature: 'SIG\n',
    })
    expect(m).toEqual({
      version: '0.2.0',
      notes: 'Остров можно двигать',
      pub_date: '2026-10-06T12:00:00.000Z',
      platforms: {
        'windows-x86_64': {
          signature: 'SIG',
          url: 'https://github.com/someone/nocturne/releases/download/v0.2.0/Alcyrel_0.2.0_x64-setup.exe',
        },
      },
    })
  })
})

describe('repoFromEndpoint', () => {
  test('reads owner/repo from the updater endpoint', () => {
    expect(repoFromEndpoint('https://github.com/someone/nocturne/releases/latest/download/latest.json')).toBe('someone/nocturne')
  })

  test('rejects endpoints that are not GitHub releases', () => {
    expect(() => repoFromEndpoint('https://example.com/latest.json')).toThrow()
  })
})

describe('write-manifest helpers', () => {
  test('verifies real repository versions are aligned', () => {
    const root = resolve(import.meta.dirname, '..')
    const versions = readProjectVersions(root)
    expect(assertVersionsMatch(versions, `v${versions.packageJson}`)).toBe(versions.packageJson)
    expect(() => assertVersionsMatch(versions, 'v9.9.9')).toThrow(/does not match/)
  })

  test('rejects mismatched versions across manifests', () => {
    expect(() =>
      assertVersionsMatch({
        packageJson: '0.3.10',
        tauriConf: '0.3.11',
        cargoToml: '0.3.10',
      }),
    ).toThrow(/Version mismatch/)
  })

  test('writes latest.json from a post-SignPath .sig file', () => {
    const root = resolve(import.meta.dirname, '..')
    const versions = readProjectVersions(root)
    const dir = mkdtempSync(join(tmpdir(), 'alcyrel-manifest-'))
    try {
      const sigPath = join(dir, 'installer.exe.sig')
      const outPath = join(dir, 'latest.json')
      writeFileSync(sigPath, 'POST_SIGNPATH_MINISIG\n', 'utf8')
      const file = `${versions.productName}_${versions.packageJson}_x64-setup.exe`
      writeReleaseManifest({
        root,
        file,
        sigPath,
        outPath,
        notes: 'Signed release',
        pubDate: new Date('2026-12-08T12:00:00Z'),
      })
      const written = JSON.parse(readFileSync(outPath, 'utf8'))
      expect(written.version).toBe(versions.packageJson)
      expect(written.notes).toBe('Signed release')
      expect(written.platforms['windows-x86_64'].signature).toBe('POST_SIGNPATH_MINISIG')
      expect(written.platforms['windows-x86_64'].url).toBe(
        `https://github.com/propanesmokerx/alcyrel/releases/download/v${versions.packageJson}/${file}`
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Alcyrel release channel', () => {
  const root = resolve(import.meta.dirname, '..')
  const versions = readProjectVersions(root)
  const make = { version: '0.4.1', notes: '', pubDate: new Date(0), repo: 'example/alcyrel', file: 'Alcyrel_0.4.1_x64-setup.exe', signature: 'fixture' }

  test('rejects old product metadata and updater endpoints', () => {
    expect(() => assertVersionsMatch({ ...versions, productName: 'Nocturne' })).toThrow(/Alcyrel/)
    expect(() => assertVersionsMatch({ ...versions, mainBinaryName: 'Nocturne' })).toThrow(/Alcyrel/)
    expect(() => assertVersionsMatch({ ...versions, updaterEndpoint: 'https://github.com/propanesmokerx/nocturne/releases/latest/download/latest.json' })).toThrow(/channel/)
    expect(() => assertVersionsMatch({ ...versions, updaterEndpoint: 'https://github.com/other/alcyrel/releases/latest/download/latest.json' })).toThrow(/channel/)
    expect(() => assertVersionsMatch({ ...versions, identifier: 'com.alcyrel.player' })).toThrow(/identifier/)
  })

  test('cannot label a stale installer or a preview as a signed update', () => {
    for (const file of ['Nocturne_0.4.1_x64-setup.exe', 'Alcyrel_0.4.0_x64-setup.exe', 'Alcyrel-Queue-Lyrics.exe']) {
      expect(() => buildManifest({ ...make, file })).toThrow(/installer/)
    }
    expect(() => buildManifest({ ...make, signature: '   ' })).toThrow(/signature/)
    expect(buildManifest(make).platforms['windows-x86_64'].url).toContain('/v0.4.1/Alcyrel_0.4.1_x64-setup.exe')
  })

  test('keeps the release job gated and local preparation offline from GitHub', () => {
    const local = readFileSync(join(root, 'scripts/release.mjs'), 'utf8')
    const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')
    expect(local).not.toMatch(/['"]release['"],\s*['"]create['"]|gh release create/)
    expect(workflow).toMatch(/release-windows:[\s\S]*?\n    environment: release\s+[\s\S]*?gh release create/)
    expect(workflow).not.toContain('--clobber')
    expect(workflow).toContain('--verify-tag')
    expect(workflow).toContain('release-signing')
    expect(workflow).toContain("steps.meta.outputs.updater_signing_enabled == 'true'")
  })

  test('uses the same application identity and hooks only current-user NSIS installs', () => {
    const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
    expect(config.identifier).toBe('com.nocturne.player')
    expect(config.bundle.targets).toEqual(['nsis'])
    expect(config.bundle.windows.nsis).toMatchObject({ installMode: 'currentUser', installerHooks: './installer-hooks.nsh' })
    const hooks = readFileSync(join(root, 'src-tauri/installer-hooks.nsh'), 'utf8')
    expect(hooks).toContain('NSIS_HOOK_POSTINSTALL')
    expect(hooks).toContain('!if "${INSTALLMODE}" == "currentUser"')
    expect(hooks).toContain('IsShortcutTarget')
    expect(hooks).toContain('$NoShortcutMode != 1')
    expect(hooks).not.toMatch(/^\s*Exec\w*\b/im)
    expect(hooks).not.toMatch(/^\s*RMDir\s+\/r\b/im)
    expect(hooks).not.toMatch(/^\s*(?:Delete|RMDir)\b[^\n]*com\.nocturne\.player/im)
  })
})
