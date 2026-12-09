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
      expect(written.platforms['windows-x86_64'].url).toContain(`/v${versions.packageJson}/${file}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
