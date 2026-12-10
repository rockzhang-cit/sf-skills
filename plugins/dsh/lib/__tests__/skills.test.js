import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { summarizeDescription, routingSignal, discoverSkills, filterSkills, toProviderItems } from '../skills.js'

const FENCE = '---'

function skill(root, dir, frontmatter, body = 'Body text.') {
  mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, dir, 'SKILL.md'), `${FENCE}\n${frontmatter}\n${FENCE}\n\n${body}\n`)
}

test('filterSkills keeps the declared names and reports misses', () => {
  const records = [{ name: 'a' }, { name: 'b' }, { name: 'c' }]
  const missing = []
  assert.deepEqual(filterSkills(records, ['a', 'c'], name => missing.push(name)).map(record => record.name), ['a', 'c'])
  assert.deepEqual(missing, [])
  assert.equal(filterSkills(records), records)
  assert.deepEqual(filterSkills(records, []), records)
  assert.deepEqual(filterSkills(records, ['z'], name => missing.push(name)), [])
  assert.deepEqual(missing, ['z'])
})

test('summarizeDescription keeps the capability, drops the routing sentences', () => {
  const raw = 'Author Apex classes and triggers. TRIGGER when: the user asks to write Apex; DO NOT TRIGGER when: the user edits metadata.'
  assert.equal(summarizeDescription(raw), 'Author Apex classes and triggers.')
})

test('summarizeDescription leaves a routing-free description alone', () => {
  assert.equal(summarizeDescription('Deploy metadata to an org.'), 'Deploy metadata to an org.')
})

test('routingSignal keeps one short sentence without the trailing period', () => {
  assert.equal(
    routingSignal('Draft SOQL. TRIGGER when: the user asks for a query.'),
    'Draft SOQL',
  )
  assert.equal(routingSignal('Deploy metadata.'), 'Deploy metadata')
})

test('routingSignal caps a long single sentence', () => {
  const signal = routingSignal(`${'word '.repeat(80)}end.`)
  assert.ok(signal.length <= 160)
  assert.equal(signal, signal.trim())
})

test('discoverSkills reads multi-line and quoted descriptions from real-shaped frontmatter', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
  skill(root, 'zeta', 'name: zeta\ndescription: "Quoted: deploy flow."')
  skill(root, 'alpha', 'name: alpha\ndescription: >\n  Folded description\n  across lines.\nlicense: Apache-2.0')
  skill(root, 'no-frontmatter', '')
  mkdirSync(join(root, 'empty'))
  const skipped = []
  const records = discoverSkills(root, 'salesforce-development', name => skipped.push(name))
  assert.deepEqual(records.map(record => record.name), ['alpha', 'zeta'])
  assert.equal(records[1].description, 'Quoted: deploy flow.')
  assert.ok(skipped.length >= 1)
})

test('toProviderItems publishes the provider shape DSH expects', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
  skill(root, 'deploy', 'name: deploy\ndescription: Deploy metadata.')
  const items = toProviderItems(discoverSkills(root, 'sfdemo'), 'sfdemo', 600)
  assert.equal(items.length, 1)
  assert.equal(items[0].provider, 'sfdemo')
  assert.equal(items[0].locator, join(root, 'deploy'))
  assert.deepEqual(items[0].invocation, { modelInvocable: true, userInvocable: true })
})
