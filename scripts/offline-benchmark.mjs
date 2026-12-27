import { performance } from 'node:perf_hooks'
import { extract, parseTables } from '../dist/index.js'
const html = '<table><tr><th>Region</th><th>Revenue</th></tr><tr><td>North</td><td>$1,234</td></tr><tr><td>South</td><td>$987</td></tr></table>'
const expected = { North: '$1,234', South: '$987' }
const started = performance.now()
let output
for (let i = 0; i < 100; i++) output = extract(html)[0]
const elapsed = performance.now() - started
const actual = Object.fromEntries(output.records.map((r) => [r.cells.Region, r.cells.Revenue]))
if (JSON.stringify(actual) !== JSON.stringify(expected) || parseTables(html).length !== 1) throw new Error('offline benchmark correctness check failed')
console.log(JSON.stringify({ tables: 100, exact: true, elapsedMs: Number(elapsed.toFixed(2)), tablesPerSecond: Number((100000 / elapsed).toFixed(1)) }, null, 2))
