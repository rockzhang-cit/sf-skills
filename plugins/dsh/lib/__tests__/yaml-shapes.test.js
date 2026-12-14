/**
 * Guard the hand-written YAML reader against YAML it only looks like it reads.
 *
 * `patches.test.js` compares the two parsers tree by tree, which catches a
 * wrong value. This file pins the shapes that GitHub Actions and DSH consume,
 * including the single-line splice that once turned two mapping keys into one
 * unparsable line while the hand-written reader happily accepted it.
 *
 * @module dsh-sf-skills-test-yaml-shapes
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { parse } from '../yaml.js'

const dshRoot = join(import.meta.dirname, '..', '..')
const workflowPath = join(dshRoot, '..', '..', '.github', 'workflows', 'release-dsh.yml')

/**
 * The reference parser, when this checkout can resolve it.
 * @returns a `parse(text)` function, or undefined.
 */
function reference() {
  try {
    const require = createRequire(join(dshRoot, '..', 'builder', 'package.json'))
    const module = require('yaml')
    return typeof module?.parse === 'function' ? module.parse : undefined
  } catch {
    return undefined
  }
}

test('single-quoted scalars lose their quotes', () => {
  assert.deepEqual(parse("a: 'plain text'"), { a: 'plain text' })
  assert.deepEqual(parse("a: 'it''s'"), { a: "it's" })
  assert.deepEqual(parse("'on': 1"), { on: 1 })
})

test('a mapping line never swallows the next line', () => {
  // Two keys spliced onto one line used to parse as one value whose text
  // happened to contain a colon; a reader that accepts `tags: ['x']  next:`
  // accepts a workflow GitHub rejects outright.
  assert.throws(() => parse("tags: ['dsh-v*']  other: 1"), /unexpected text after a flow sequence/u)
  assert.deepEqual(parse('a: 1\nb: 2'), { a: 1, b: 2 })
})

test('the release workflow reads the same through both parsers', t => {
  const parseReference = reference()
  if (parseReference === undefined) {
    t.diagnostic('the reference `yaml` package is not installed beside plugins/builder; skipped')
    return
  }
  const text = readFileSync(workflowPath, 'utf8')
  assert.deepEqual(parse(text), parseReference(text))
})

test('the release workflow stays a workflow GitHub can dispatch', () => {
  const workflow = parse(readFileSync(workflowPath, 'utf8'))
  assert.ok(Object.hasOwn(workflow, 'on'))
  assert.deepEqual(workflow.on.push.tags, ['dsh-v*'])
  assert.equal(workflow.on.workflow_dispatch.inputs['dry-run'].type, 'boolean')
  assert.equal(workflow.on.workflow_dispatch.inputs.bundle.type, 'string')
  assert.equal(workflow.permissions['id-token'], 'write')
  // Verification lives in `prepare`, staging runs once per bundle in `stage`.
  assert.ok(Array.isArray(workflow.jobs.prepare.steps) && workflow.jobs.prepare.steps.length >= 5)
  assert.ok(Array.isArray(workflow.jobs.stage.steps) && workflow.jobs.stage.steps.length >= 4)
  assert.deepEqual(workflow.jobs.stage.needs, 'prepare')
  assert.equal(workflow.jobs.stage.strategy['fail-fast'], false)
})
