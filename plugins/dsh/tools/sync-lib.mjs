import { readdirSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const from = resolve('lib')
const to = resolve('salesforce-development/lib')

function copy(src, dst) {
  mkdirSync(dst, { recursive: true })
  const wanted = new Set()
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue
    wanted.add(entry.name)
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copy(s, d)
    else copyFileSync(s, d)
  }
  // Mirror, not overlay: a module deleted from the shared runtime must not
  // survive in the pilot's published copy. This also drops `__tests__`.
  for (const entry of readdirSync(dst, { withFileTypes: true })) {
    if (!wanted.has(entry.name)) rmSync(join(dst, entry.name), { recursive: true, force: true })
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
