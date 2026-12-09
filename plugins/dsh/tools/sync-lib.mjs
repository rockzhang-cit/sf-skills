import { readdirSync, mkdirSync, copyFileSync, statSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const from = resolve('lib')
const to = resolve('salesforce-development/lib')

function copy(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copy(s, d)
    else copyFileSync(s, d)
  }
}

copy(from, to)

// generate.mjs rewrites the host-side modules so their relative imports match
// the one-level-deeper layout a bundle uses.
for (const name of readdirSync(to)) {
  if (!name.endsWith('.js')) continue
  const file = join(to, name)
  const text = readFileSync(file, 'utf8')
  if (text.includes("from '../lib/")) writeFileSync(file, text.replaceAll("from '../lib/", "from './lib/"))
}

console.log('synced', from, '->', to, existsSync(to))
