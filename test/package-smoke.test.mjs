import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve('.')
const pack = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json'], { cwd: root, encoding: 'utf8' }))[0].filename
const consumer = mkdtempSync(join(tmpdir(), 'tablextract-package-'))

try {
  execFileSync('npm', ['install', '--prefix', consumer, join(root, pack), 'pdfjs-dist@5.4.296', '--ignore-scripts', '--no-audit', '--no-fund'], { stdio: 'inherit' })
  const html = '<table><tr><th rowspan="2">Item</th><th colspan="2">Week</th></tr><tr><th>One</th><th>Two</th></tr><tr><td>Coffee</td><td>3</td><td>4</td></tr></table>'
  const input = join(consumer, 'table.html')
  writeFileSync(input, html)
  const bin = join(consumer, 'node_modules', '.bin', 'tablextract')
  const cli = JSON.parse(execFileSync(bin, ['json', input], { encoding: 'utf8' }))
  assert.equal(cli[0].kind, 'data')
  assert.deepEqual(cli[0].columns, [['Item'], ['Week', 'One'], ['Week', 'Two']])
  const lib = execFileSync(process.execPath, ['--conditions=development', '--input-type=module', '--eval', `import { extract } from '@context-dot-dev/tablextract'; const t=extract(${JSON.stringify(html)})[0]; if(t.kind !== 'data' || t.records[0].cells['Week > Two'] !== '4') process.exit(1)`], { cwd: consumer, encoding: 'utf8' })
  assert.equal(lib, '')
  const pdf = join(root, 'test/fixtures/pdf/datasheet-text-gap.pdf')
  const pdfOut = JSON.parse(execFileSync(bin, ['json', pdf, '--max-pages', '1'], { encoding: 'utf8' }))
  assert.ok(pdfOut.length > 0)
  console.log('packed package smoke: HTML nested headers, development condition, CLI, PDF fixture')
} finally {
  rmSync(consumer, { recursive: true, force: true })
}
