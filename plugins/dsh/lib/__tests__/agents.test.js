/**
 * Tests for the agent -> preset mapping.
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverAgents, dshDescription, splitAgentFile, agentSkills, agentTools, toolRowConfigs, presetPlugins } from '../agents.js'

const UPSTREAM = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'builder', 'salesforce-development')

test('splitAgentFile separates frontmatter fields from the body', () => {
  const { fields, body } = splitAgentFile('---\nname: x\ndescription: d\ntools: Read, Write\n---\n\nBody text.\n')
  assert.deepEqual(fields, { name: 'x', description: 'd', tools: 'Read, Write' })
  assert.equal(body, 'Body text.')
})

test('dshDescription replaces the auto-activation claim', () => {
  assert.equal(
    dshDescription('Primary agent. Activates automatically in Salesforce projects (sfdx-project.json present).'),
    'Primary agent. Select this preset in a Salesforce project (sfdx-project.json present).',
  )
})

test('agentSkills reads the frontmatter list', () => {
  assert.deepEqual(agentSkills('agentforce-generate, agentforce-test'), ['agentforce-generate', 'agentforce-test'])
  assert.deepEqual(agentSkills('[a, b]'), ['a', 'b'])
  assert.deepEqual(agentSkills(''), [])
})

test('agentTools maps Claude Code names onto DSH tool names', () => {
  assert.deepEqual(agentTools('Read, Write, Edit, Bash, Glob, Grep, Skill'), [
    'Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Skill',
  ])
  assert.deepEqual(agentTools('bash, read, websearch'), ['Bash', 'Read', 'WebSearch'])
  assert.deepEqual(agentTools('*'), ['*'])
})

test('toolRowConfigs turns the allow-list into explicit row flags', () => {
  const { rows, unmapped } = toolRowConfigs(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Skill'])
  const byRow = Object.fromEntries(rows.map(row => [row.row, row.config]))
  assert.deepEqual(byRow['tool-fs'], { read: true, write: true, edit: true })
  assert.deepEqual(byRow.shell, { bash: true, pwsh: true })
  assert.deepEqual(byRow['tool-web'], { search: false, fetch: false })
  assert.deepEqual(unmapped, ['Skill'])
})

test('toolRowConfigs grants everything for a wildcard agent', () => {
  const { rows, unmapped } = toolRowConfigs(['*'])
  const byRow = Object.fromEntries(rows.map(row => [row.row, row.config]))
  assert.deepEqual(byRow['tool-fs'], { read: true, write: true, edit: true })
  assert.deepEqual(byRow['tool-web'], { search: true, fetch: true })
  assert.deepEqual(unmapped, [])
})

test('presetPlugins builds an isolated preset with the agent persona and tool rows', () => {
  const { plugins } = presetPlugins({
    name: 'salesforce-dev',
    description: 'Primary agent.',
    tools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Skill'],
    body: 'You are a Salesforce development assistant.',
  }, { rows: [{ id: 'skill-provider', name: 'sf-salesforce-development', config: {} }] })
  assert.equal(plugins[0].name, '@deepseek-ai/dsh-persona')
  assert.equal(plugins[0].config.prefix, 'You are a Salesforce development assistant.')
  const ids = plugins.map(row => row.id)
  assert.deepEqual(ids, [
    'persona', 'planning', 'compaction', 'shell', 'tool-fs', 'tool-fs-search', 'tool-web', 'skill-filesystem', 'skill-provider',
  ])
  const shell = plugins.find(row => row.id === 'shell')
  assert.equal(shell.name, 'cordis:group')
  assert.deepEqual(shell.isolate, { terminals: true })
  const pwsh = shell.config.find(row => row.id === 'tool-pwsh-persistent')
  assert.equal(pwsh.disabled, false)
  assert.equal(plugins.find(row => row.id === 'tool-web').disabled, true)
})

test('discoverAgents reads the upstream agent', () => {
  const agents = discoverAgents(join(UPSTREAM, 'agents'))
  assert.equal(agents.length, 1)
  assert.equal(agents[0].name, 'salesforce-dev')
  assert.deepEqual(agents[0].tools, ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Skill'])
  assert.deepEqual(agents[0].skills, [])
  assert.match(agents[0].body, /Capability Resolution Hierarchy/u)
})
