import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const stable = /^\d+\.\d+\.\d+$/
export const compare = (a, b) => a.split('.').map(Number).reduce((r, n, i) => r || Math.sign(n - Number(b.split('.')[i])), 0)
export function decide({ base, latest, runtimeChanged, dryRun = false }) {
  if (!stable.test(base) || !stable.test(latest)) throw new Error('versions must be stable semver')
  const relation = compare(base, latest)
  if (relation > 0) return { version: base, publish: !dryRun, auto: false, explicit: true }
  const auto = runtimeChanged || dryRun
  const version = auto ? `${latest.split('.').slice(0, 2).join('.')}.${Number(latest.split('.')[2]) + 1}` : base
  return { version, publish: runtimeChanged && !dryRun, auto, explicit: false }
}

const manifest = (p) => Object.fromEntries(['bin', 'exports', 'peerDependencies', 'peerDependenciesMeta', 'dependencies', 'engines', 'type', 'sideEffects'].map((k) => [k, p[k] ?? null]))
const list = (archive) => execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
const readArchive = (archive, file) => execFileSync('tar', ['-xOf', archive, `package/${file}`])
export function runtimeDiff({ archive, root = process.cwd() }) {
  const packaged = new Set(list(archive).filter((x) => /^package\/(dist\/.*\.(?:js|d\.ts)|models\/cursed\.bin)$/.test(x)).map((x) => x.slice(8)))
  const local = new Set(['models/cursed.bin', ...execFileSync('find', ['dist', '-type', 'f', '(', '-name', '*.js', '-o', '-name', '*.d.ts', ')'], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean)])
  if (!isDeepStrictEqual([...packaged].sort(), [...local].sort())) return true
  for (const file of packaged) if (!readArchive(archive, file).equals(readFileSync(join(root, file)))) return true
  return !isDeepStrictEqual(manifest(JSON.parse(readArchive(archive, 'package.json'))), manifest(JSON.parse(readFileSync(join(root, 'package.json')))))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pkg = JSON.parse(readFileSync('package.json'))
  const latest = JSON.parse(execFileSync('npm', ['view', pkg.name + '@latest', 'version', 'dist.integrity', '--json', '--prefer-online'], { encoding: 'utf8' }))
  if (!stable.test(latest.version) || typeof latest['dist.integrity'] !== 'string') throw new Error('npm returned incomplete latest metadata')
  const temp = mkdtempSync(join(tmpdir(), 'tablextract-release-'))
  try {
    const packed = JSON.parse(execFileSync('npm', ['pack', `${pkg.name}@${latest.version}`, '--pack-destination', temp, '--ignore-scripts', '--json'], { encoding: 'utf8' }))[0]
    if (packed.integrity !== latest['dist.integrity']) throw new Error('downloaded npm tarball integrity does not match registry')
    const changed = runtimeDiff({ archive: join(temp, packed.filename) })
    console.log(JSON.stringify({ ...decide({ base: pkg.version, latest: latest.version, runtimeChanged: changed, dryRun: process.env.RELEASE_DRY_RUN === 'true' }), runtimeChanged: changed, latest: latest.version }))
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
