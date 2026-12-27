import { readFileSync, writeFileSync } from 'node:fs'

// During private development, npm readers cannot fetch repository images or source links.
const path = 'README.md'
const source = readFileSync(path, 'utf8')
const install = source.indexOf('## Install')
const end = source.indexOf('[Full results and limitations]', install)
const intro = source.match(/<strong>(Turn messy [^<]+)<\/strong>/)?.[1]
if (install < 0 || end < 0 || !intro) throw new Error('Check the npm README layout before publishing')
const body = source.slice(install, end).replace(/<p align="center">[\s\S]*?<\/p>/g, '').trim()
if (/(?:src|href)=['"](?:https?:\/\/github\.com\/|docs\/assets\/)/i.test(body) || !body.includes('npm install @context-dot-dev/tablextract')) {
  throw new Error('Check npm README links and install instructions')
}
writeFileSync(path, ['# Tablextract', intro + ' Runs offline in Node.js and browsers. No API key required.', body, 'MIT License'].join('\n\n').replace(/\n{3,}/g, '\n\n') + '\n')
