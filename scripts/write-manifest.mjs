// CI helper: verifies version consistency across package.json / tauri.conf.json / Cargo.toml
// and generates latest.json for the Tauri updater from the FINAL (post-SignPath) installer .sig.
//
// Usage:
//   node scripts/write-manifest.mjs --check-versions [--tag v0.3.10]
//   node scripts/write-manifest.mjs --file Alcyrel_0.3.10_x64-setup.exe --sig path/to/file.sig --out release/latest.json [--notes "..."]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildManifest, repoFromEndpoint } from './manifest.mjs'

export function readProjectVersions(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const cargoToml = readFileSync(join(root, 'src-tauri', 'Cargo.toml'), 'utf8')
  const cargoMatch = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)
  if (!cargoMatch) {
    throw new Error('Could not find version in src-tauri/Cargo.toml')
  }
  return {
    packageJson: String(pkg.version ?? ''),
    tauriConf: String(conf.version ?? ''),
    cargoToml: cargoMatch[1],
    productName: String(conf.productName ?? ''),
    mainBinaryName: String(conf.mainBinaryName ?? ''),
    identifier: String(conf.identifier ?? ''),
    updaterEndpoint: String(conf.plugins?.updater?.endpoints?.[0] ?? ''),
  }
}

export function assertVersionsMatch(versions, expectedTag = '') {
  const { packageJson, tauriConf, cargoToml } = versions
  if (!/^\d+\.\d+\.\d+$/.test(packageJson)) {
    throw new Error(`Invalid package.json version: ${packageJson}`)
  }
  if (packageJson !== tauriConf || packageJson !== cargoToml) {
    throw new Error(
      `Version mismatch: package.json=${packageJson}, tauri.conf.json=${tauriConf}, Cargo.toml=${cargoToml}`,
    )
  }
  if (versions.productName !== 'Alcyrel' || versions.mainBinaryName !== 'Alcyrel') {
    throw new Error('Expected the Alcyrel product and executable names')
  }
  if (versions.identifier !== 'com.nocturne.player') throw new Error('Unexpected application identifier: profile migration required')
  if (repoFromEndpoint(versions.updaterEndpoint) !== 'propanesmoker123/alcyrel') {
    throw new Error('Unexpected Alcyrel updater channel')
  }
  if (expectedTag) {
    const cleanTag = expectedTag.replace(/^refs\/tags\//, '').replace(/^v/, '')
    if (cleanTag !== packageJson) {
      throw new Error(`Tag version (${cleanTag}) does not match project version (${packageJson})`)
    }
  }
  return packageJson
}

export function writeReleaseManifest({ root, file, sigPath, outPath, notes = '', pubDate = new Date() }) {
  const versions = readProjectVersions(root)
  const version = assertVersionsMatch(versions)
  const repo = repoFromEndpoint(versions.updaterEndpoint)
  const signature = readFileSync(sigPath, 'utf8').trim()
  if (!signature) {
    throw new Error(`Signature file is empty: ${sigPath}`)
  }
  const manifest = buildManifest({ version, notes, pubDate, repo, file, signature })
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--check-versions') {
      out.checkVersions = true
    } else if (key.startsWith('--') && i + 1 < argv.length) {
      out[key.slice(2)] = argv[i + 1]
      i += 1
    }
  }
  return out
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = resolve(import.meta.dirname, '..')
  const args = parseCliArgs(process.argv.slice(2))
  if (args.checkVersions) {
    const versions = readProjectVersions(root)
    const version = assertVersionsMatch(versions, args.tag ?? '')
    console.log(`version=${version}`)
    console.log(`product_name=${versions.productName}`)
    process.exit(0)
  }
  if (!args.file || !args.sig || !args.out) {
    console.error('Usage: node scripts/write-manifest.mjs --file <name> --sig <sigPath> --out <outPath> [--notes "..."]')
    process.exit(1)
  }
  const manifest = writeReleaseManifest({
    root,
    file: args.file,
    sigPath: resolve(args.sig),
    outPath: resolve(args.out),
    notes: args.notes ?? process.env.RELEASE_NOTES ?? '',
  })
  console.log(`Wrote updater manifest for v${manifest.version} -> ${args.out}`)
}
