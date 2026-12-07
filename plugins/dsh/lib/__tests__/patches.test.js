/**
 * The generated patch files must be parseable YAML.
 *
 * The preset row carries whole agent bodies as literal blocks, which is
 * exactly the shape a hand-rolled emitter gets wrong: a body emitted at
 * column 0 parses as a new mapping and DSH refuses the overlay with
 * `All mapping items must start at the same column`. Unit tests that only
 * inspect the object graph cannot see that, so these read the files back with
 * a real YAML parser.
 *
 * @module dsh-sf-skills-test-yaml
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { parse, scalar } from '../yaml.js'

const here = dirname(fileURLToPath(import.meta.url))
const dshRoot = join(here, '..', '..')
const vendorsRoot = join(dshRoot, '..', 'builder')

/** Bundles that ship a `cordis.patch.yml` on disk. */
function bundles() {
  return readdirSync(dshRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => existsSync(join(dshRoot, name, 'cordis.patch.yml')))
    .sort()
}

/**
 * A reference parser, when one is installed beside the bundle root.
 *
 * `yaml` is a real dependency of DSH's own loader, but this repository ships
 * no dependencies at all, so the reference check runs only when a checkout
 * puts the package where `node_modules` can resolve it.
 * @returns a `parse(text)` function, or undefined.
 */
function referenceParser() {
  try {
    const require = createRequire(join(vendorsRoot, 'package.json'))
    const module = require('yaml')
    return typeof module?.parse === 'function' ? module.parse : undefined
  } catch {
    return undefined
  }
}

test('every bundle patch parses as one insert row', () => {
  const files = bundles()
  assert.ok(files.length >= 22, `expected at least 22 bundles, found ${files.length}`)
  for (const name of files) {
    const text = readFileSync(join(dshRoot, name, 'cordis.patch.yml'), 'utf8')
    const document = parse(text)
    assert.ok(Array.isArray(document), `${name}: expected a document`)
    assert.equal(document.length, 1, `${name}: expected one insert block`)
    const rows = document[0].insert
    assert.ok(Array.isArray(rows) && rows.length > 0, `${name}: expected insert rows`)
    for (const row of rows) {
      assert.equal(typeof row.id, 'string', `${name}: every row needs an id`)
      assert.equal(typeof row.name, 'string', `${name}: ${row.id} needs a module name`)
    }
  }
})

test('a persona prefix keeps its whole body', () => {
  for (const name of bundles()) {
    const rows = parse(readFileSync(join(dshRoot, name, 'cordis.patch.yml'), 'utf8'))[0].insert
    for (const row of rows.filter(candidate => String(candidate.id).startsWith('preset-'))) {
      const persona = row.config.plugins.find(plugin => plugin.id === 'persona' || plugin.id.endsWith('-persona'))
      assert.ok(persona !== undefined, `${name}: ${row.id} has no persona row`)
      const prefix = persona.config.prefix
      assert.equal(typeof prefix, 'string', `${name}: persona prefix must be text`)
      assert.ok(prefix.length > 200, `${name}: persona prefix lost its body (${prefix.length} chars)`)
      assert.ok(prefix.startsWith('#') || /^[A-Z]|^You\b/u.test(prefix), `${name}: persona prefix does not start at its first line`)
      assert.ok(!prefix.includes('  ' + '\n'), `${name}: persona prefix kept indentation`)
    }
  }
})

test('the reference parser agrees with ours when it is available', t => {
  const reference = referenceParser()
  if (reference === undefined) {
    t.diagnostic('the reference `yaml` package is not installed beside plugins/builder; skipped')
    return
  }
  for (const name of bundles()) {
    const text = readFileSync(join(dshRoot, name, 'cordis.patch.yml'), 'utf8')
    assert.deepEqual(parse(text), reference(text), `${name}: parsers disagree`)
  }
})

test('flow sequences read like YAML, not like JSON', () => {
  // The release workflow triggers on `['dsh-v*']`; a JSON-only reader turned
  // every unquoted or single-quoted flow sequence into a parse error.
  assert.deepEqual(parse("tags: ['dsh-v*', main]"), { tags: ['dsh-v*', 'main'] })
  assert.deepEqual(parse('tags: [a, b]'), { tags: ['a', 'b'] })
  assert.deepEqual(parse('empty: []'), { empty: [] })
  assert.deepEqual(parse('- [1, 2]'), [[1, 2]])
  assert.deepEqual(parse('mixed: ["a, b", \'c\', 3]'), { mixed: ['a, b', 'c', 3] })
})

test('the release workflow is valid YAML with a stage-only trigger', () => {
  const workflow = parse(readFileSync(join(dshRoot, '..', '..', '.github', 'workflows', 'release-dsh.yml'), 'utf8'))
  // Quoted, because YAML 1.1 readers turn a bare `on` into the boolean true
  // and GitHub then reports "Workflow does not have workflow_dispatch trigger".
  assert.ok(Object.hasOwn(workflow, 'on'), 'the trigger key must stay the string "on"')
  assert.deepEqual(workflow.on.push.tags, ['dsh-v*'])
  assert.equal(workflow.permissions['id-token'], 'write')
  assert.equal(workflow.on.pull_request, undefined, 'a pull request must never reach the registry')
})
