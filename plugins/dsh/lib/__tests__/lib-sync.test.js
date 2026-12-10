/**
 * One shared runtime, many copies: keep them byte-for-byte equal.
 *
 * `generate.mjs` copies `lib/` into every generated bundle, and `sync-lib.mjs`
 * copies it into the pilot (`generate.mjs` returns early for the pilot). Both
 * are easy to forget after editing a shared module; a stale copy is invisible
 * until an installed tarball runs it. This test makes the drift fail here.
 *
 * @module dsh-sf-skills-test-lib-sync
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dshRoot = join(import.meta.dirname, '..', '..')
const sharedRoot = join(dshRoot, 'lib')
const SKIP = new Set(['__tests__', 'node_modules'])
const NOT_BUNDLES = new Set(['lib', 'tools', 'docs', 'node_modules'])

/**
 * Every file under one runtime directory, relative and sorted.
 * @param root - the directory.
 * @param prefix - the path accumulated so far.
 * @returns relative paths.
 */
function walk(root, prefix = '') {
  const files = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...walk(root, relative))
    else files.push(relative)
  }
  return files.sort()
}

/**
 * Read one runtime directory into `path -> text`.
 * @param root - the directory.
 * @returns the snapshot.
 */
function snapshot(root) {
  return new Map(walk(root).map(file => [file, readFileSync(join(root, file), 'utf8')]))
}

/**
 * Every bundle directory, pilot included.
 * @returns absolute paths, sorted.
 */
function bundleDirs() {
  return readdirSync(dshRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !NOT_BUNDLES.has(entry.name))
    .map(entry => join(dshRoot, entry.name))
    .filter(dir => existsSync(join(dir, 'package.json')))
    .sort()
}

test('every bundle ships the shared runtime byte for byte', () => {
  const expected = snapshot(sharedRoot)
  const expectedFiles = [...expected.keys()]
  assert.ok(expectedFiles.length > 0, 'lib/ is empty')
  const bundles = bundleDirs()
  assert.ok(bundles.length > 1, `expected the pilot and generated bundles, found ${bundles.length}`)
  for (const dir of bundles) {
    const lib = join(dir, 'lib')
    const name = dir.slice(dshRoot.length + 1).replace(/\\/gu, '/')
    assert.ok(existsSync(lib), `${name}/lib is missing`)
    assert.equal(existsSync(join(lib, '__tests__')), false, `${name}/lib ships the test suite`)
    const actual = snapshot(lib)
    assert.deepEqual([...actual.keys()], expectedFiles,
      `${name}/lib differs from lib/; run "node tools/sync-lib.mjs" (pilot) or "node tools/dsh-convert/generate.mjs"`)
    for (const [file, text] of expected) {
      assert.equal(actual.get(file), text, `${name}/lib/${file} is stale; rerun the sync/generator`)
    }
  }
})

test('release.mjs syncs the pilot runtime before regenerating', () => {
  const source = readFileSync(join(dshRoot, 'tools', 'release.mjs'), 'utf8')
  const sync = source.indexOf('sync-lib.mjs')
  const generate = source.indexOf("'dsh-convert', 'generate.mjs'")
  assert.ok(sync !== -1, 'release.mjs no longer runs sync-lib.mjs')
  assert.ok(generate !== -1, 'release.mjs no longer runs generate.mjs')
  assert.ok(sync < generate, 'sync-lib must run before the generator')
})
