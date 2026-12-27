import assert from 'node:assert/strict'
import { decide } from '../scripts/release-plan.mjs'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeDiff } from '../scripts/release-plan.mjs'

const fixture = mkdtempSync(join(tmpdir(), 'tablextract-runtime-'))
const pkg = join(fixture, 'package')
mkdirSync(join(pkg, 'dist'), { recursive: true })
mkdirSync(join(pkg, 'models'), { recursive: true })
writeFileSync(join(pkg, 'dist', 'index.js'), 'export const value = 1\n')
writeFileSync(join(pkg, 'dist', 'index.d.ts'), 'export declare const value: number\n')
writeFileSync(join(pkg, 'models', 'cursed.bin'), Buffer.from([1, 2, 3]))
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { tablextract: 'dist/cli.js' }, exports: { '.': './dist/index.js' }, engines: { node: '>=22' }, type: 'module', sideEffects: false }, null, 2))
const root = join(fixture, 'root')
cpSync(pkg, root, { recursive: true })
const archive = join(fixture, 'fixture.tgz')
execFileSync('tar', ['-czf', archive, 'package'], { cwd: fixture })
assert.equal(runtimeDiff({ archive, root }), false, 'identical runtime is unchanged')
writeFileSync(join(root, 'README.md'), '# changed documentation\n')
const local = JSON.parse(readFileSync(join(root, 'package.json')))
local.scripts = { test: 'different' }
writeFileSync(join(root, 'package.json'), JSON.stringify(local))
assert.equal(runtimeDiff({ archive, root }), false, 'README and scripts do not affect runtime')
writeFileSync(join(root, 'dist', 'index.js'), 'export const value = 2\n')
assert.equal(runtimeDiff({ archive, root }), true, 'changed built JavaScript affects runtime')
rmSync(fixture, { recursive: true, force: true })

assert.deepEqual(decide({ base: '0.1.1', latest: '0.1.0', runtimeChanged: false }), { version: '0.1.1', publish: true, auto: false, explicit: true })
assert.deepEqual(decide({ base: '0.1.0', latest: '0.1.1', runtimeChanged: true }), { version: '0.1.2', publish: true, auto: true, explicit: false })
assert.deepEqual(decide({ base: '0.1.0', latest: '0.1.0', runtimeChanged: false }), { version: '0.1.0', publish: false, auto: false, explicit: false })
assert.deepEqual(decide({ base: '0.1.0', latest: '0.1.0', runtimeChanged: true }), { version: '0.1.1', publish: true, auto: true, explicit: false })
assert.deepEqual(decide({ base: '0.1.0', latest: '0.1.0', runtimeChanged: true, dryRun: true }), { version: '0.1.1', publish: false, auto: true, explicit: false })
assert.deepEqual(decide({ base: '0.1.0', latest: '0.1.0', runtimeChanged: false, dryRun: true }), { version: '0.1.1', publish: false, auto: true, explicit: false })
console.log('release plan semver decisions pass')

// npm README policy rejects repository asset/source links in HTML, Markdown and bare URL forms.
const readmeFixture = mkdtempSync(join(tmpdir(), 'tablextract-readme-'))
const readmeScript = fileURLToPath(new URL('../scripts/npm-readme.mjs', import.meta.url))
const readme = (body) => `<strong>Turn messy tables into JSON</strong>\n## Install\n${body}\n[Full results and limitations]`
for (const body of ['npm install @context-dot-dev/tablextract\n![x](docs/assets/a.png)', 'npm install @context-dot-dev/tablextract\n[repo](https://github.com/x/y)', 'npm install @context-dot-dev/tablextract\ngithub.com/x/y']) {
	writeFileSync(join(readmeFixture, 'README.md'), readme(body))
	assert.throws(() => execFileSync(process.execPath, [readmeScript], { cwd: readmeFixture, stdio: 'pipe' }), /Check npm README links/)
}
writeFileSync(join(readmeFixture, 'README.md'), readme('npm install @context-dot-dev/tablextract'))
execFileSync(process.execPath, [readmeScript], { cwd: readmeFixture })
rmSync(readmeFixture, { recursive: true, force: true })
