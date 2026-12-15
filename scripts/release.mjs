// Prepare a local Alcyrel build and latest.json. This command never publishes.
// Only the reviewed GitHub Actions release job should publish a new version.
//
//   npm run release -- 0.2.0 "Что нового в этой версии"
//
// Signing key: TAURI_SIGNING_PRIVATE_KEY (+ _PASSWORD) or %USERPROFILE%\.tauri\nocturne.key.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildManifest, repoFromEndpoint } from './manifest.mjs'
import { assertVersionsMatch, readProjectVersions } from './write-manifest.mjs'

const root = resolve(import.meta.dirname, '..')
const [version, notes = ''] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('Укажите версию: npm run release -- 0.2.0 "Что нового"')
  process.exit(1)
}

const confPath = join(root, 'src-tauri', 'tauri.conf.json')
const conf = JSON.parse(readFileSync(confPath, 'utf8'))
assertVersionsMatch(readProjectVersions(root))
const productName = conf.productName
const repo = repoFromEndpoint(conf.plugins.updater.endpoints[0])


// 1. Pre-flight checks before mutating any version files.
const keyFile = join(homedir(), '.tauri', 'nocturne.key')
const env = { ...process.env }
if (!env.TAURI_SIGNING_PRIVATE_KEY) {
  if (!existsSync(keyFile)) {
    console.error(`Нет ключа подписи: ${keyFile}`)
    process.exit(1)
  }
  env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(keyFile, 'utf8')
}
env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= ''

// 2. Version everywhere.
conf.version = version
writeFileSync(confPath, `${JSON.stringify(conf, null, 2)}\n`)
const pkgPath = join(root, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
pkg.version = version
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
const cargoPath = join(root, 'src-tauri', 'Cargo.toml')
writeFileSync(cargoPath, readFileSync(cargoPath, 'utf8').replace(/^version = ".*"$/m, `version = "${version}"`))

// 3. Signed build.
const build = spawnSync('npx', ['tauri', 'build', '--features', 'native-bridge'], { cwd: root, env, stdio: 'inherit', shell: true })
if (build.status !== 0) process.exit(build.status ?? 1)

// 3. latest.json next to the installer.
const file = `${productName}_${version}_x64-setup.exe`
const bundleDir = join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis')
const exe = join(bundleDir, file)
const signature = readFileSync(`${exe}.sig`, 'utf8')
const outDir = join(root, 'release', `v${version}`)
mkdirSync(outDir, { recursive: true })
const manifestPath = join(outDir, 'latest.json')
writeFileSync(manifestPath, `${JSON.stringify(buildManifest({ version, notes, pubDate: new Date(), repo, file, signature }), null, 2)}\n`)
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const sumsPath = join(outDir, 'SHA256SUMS.txt')
const sumsContent = [
  `${sha256(exe)}  ${file}`,
  `${sha256(manifestPath)}  latest.json`,
].join('\n') + '\n'
writeFileSync(sumsPath, sumsContent, 'utf8')
console.log(`\nУстановщик: ${exe}\nМанифест:   ${manifestPath}\nХеши:       ${sumsPath}`)

// Publication is deliberately outside this helper; never skip the environment review.
console.log('Готово локально. Ничего не опубликовано. Для публикации нужен отдельный выпуск через проверяемый workflow release.')
