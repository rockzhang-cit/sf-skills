import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commandDefinition, dshToolName, discoverCommands, readCommand, registerCommands, renderPrompt,
} from '../commands.js'

const FENCE = '---'

function command(root, name, frontmatter, body = 'Body text one.\n\nBody text two.') {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, `${name}.md`), `${FENCE}\n${frontmatter}\n${FENCE}\n\n${body}\n`)
}

test('readCommand reads description, argument hint and mapped tools', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'login', [
    'description: Authenticate to a new Salesforce org.',
    'allowed-tools:',
    '  - Bash',
    'argument-hint: "[--alias <name>]"',
  ].join('\n'))
  const record = readCommand(join(root, 'login.md'))
  assert.equal(record.name, 'login')
  assert.equal(record.description, 'Authenticate to a new Salesforce org.')
  assert.equal(record.hint, '[--alias <name>]')
  assert.deepEqual(record.tools, ['Bash'])
  assert.equal(record.manualOnly, false)
  assert.match(record.body, /Body text one\./)
  assert.doesNotMatch(record.body, /description:/)
})

test('readCommand reads flow-style tool lists and the manual-only flag', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'setup', 'description: Scan tools.\nallowed-tools: [Bash, Read]\ndisable-model-invocation: true')
  const record = readCommand(join(root, 'setup.md'))
  assert.deepEqual(record.tools, ['Bash', 'Read'])
  assert.equal(record.manualOnly, true)
})

test('readCommand rejects a file without a description', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'bare', 'allowed-tools: [Bash]')
  assert.equal(readCommand(join(root, 'bare.md')), undefined)
})

test('dshToolName maps Claude Code tool spellings', () => {
  assert.equal(dshToolName('Bash(sf:*)'), 'Bash')
  assert.equal(dshToolName('TodoWrite'), 'TodoWrite')
  assert.equal(dshToolName('Read'), 'Read')
  assert.equal(dshToolName('mcp__sf__run'), 'mcp__sf__run')
})

test('discoverCommands flattens grouped command directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'status', 'description: Show status.')
  command(join(root, 'org'), 'list', 'description: List orgs.')
  const names = discoverCommands(root).map(record => record.name)
  assert.deepEqual(names, ['org-list', 'status'])
})

test('renderPrompt substitutes the invocation input for $ARGUMENTS', () => {
  assert.equal(renderPrompt('Run with $ARGUMENTS now.', '  --all  '), 'Run with --all now.')
})

test('renderPrompt expands ${CLAUDE_PLUGIN_ROOT} for the DSH shell', () => {
  const interpreter = process.platform === 'win32' ? 'py -3' : 'python3'
  assert.equal(
    renderPrompt('Run ${CLAUDE_PLUGIN_ROOT}/scripts/sf-context status now.', '', 'C:\\plugin\\root\\'),
    `Run ${interpreter} "C:/plugin/root/scripts/sf_context.py" status now.`,
  )
  // The upstream body also quotes the shim in a few places.
  assert.equal(
    renderPrompt('Run "${CLAUDE_PLUGIN_ROOT}/scripts/sf-context" status now.', '', 'C:\\plugin\\root'),
    `Run ${interpreter} "C:/plugin/root/scripts/sf_context.py" status now.`,
  )
  // A non-shim path is only substituted, never rewritten.
  assert.equal(
    renderPrompt('Read ${CLAUDE_PLUGIN_ROOT}/docs/guide.md', '', 'C:\\plugin\\root'),
    'Read C:/plugin/root/docs/guide.md',
  )
  // Claude's plugin-qualified command is the bare DSH command.
  assert.equal(
    renderPrompt('Run /salesforce-development:status now.', '', ''),
    'Run /status now.',
  )
  // No root in the bundle (the preset command shim) leaves the placeholder.
  assert.equal(
    renderPrompt('Run ${CLAUDE_PLUGIN_ROOT}/x $ARGUMENTS', '--a', ''),
    'Run ${CLAUDE_PLUGIN_ROOT}/x --a',
  )
})

test('commandDefinition prepends a painted surface and reports success', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'status', 'description: Status.', 'Body $ARGUMENTS.')
  const sent = []
  const definition = commandDefinition(readCommand(join(root, 'status.md')), (agent, text) => sent.push(text), undefined, {
    root: '/plugin',
    paint: async () => 'SURFACE',
  })
  const result = definition.handler({ agent: 'a', rawInput: '', attachments: [], signal: new AbortController().signal })
  assert.deepEqual(result, { kind: 'success' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sent[0], 'SURFACE\n\n---\n\nBody .')
})

test('a painted prompt replaces the upstream body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'status', 'description: Status.', 'UPSTREAM BODY.')
  const sent = []
  const definition = commandDefinition(readCommand(join(root, 'status.md')), (agent, text) => sent.push(text), undefined, {
    paint: async () => ({ surface: 'SURFACE', prompt: 'INSTRUCTION' }),
  })
  definition.handler({ agent: 'a', rawInput: '', attachments: [], signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sent[0], 'SURFACE\n\n---\n\nINSTRUCTION')
})

test('a fallback prompt is delivered without a surface', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'status', 'description: Status.', 'UPSTREAM BODY.')
  const sent = []
  const definition = commandDefinition(readCommand(join(root, 'status.md')), (agent, text) => sent.push(text), undefined, {
    paint: async () => ({ surface: '', prompt: 'NO SURFACE' }),
  })
  definition.handler({ agent: 'a', rawInput: '', attachments: [], signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sent[0], 'NO SURFACE')
})

test('a command override replaces the upstream body', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'plugin-install', 'description: Install.', 'UPSTREAM BODY.')
  const sent = []
  const definition = commandDefinition(readCommand(join(root, 'plugin-install.md')), (agent, text) => sent.push(text), undefined, {
    overrides: { 'plugin-install': 'USE PLUGIN_MANAGER' },
  })
  definition.handler({ agent: 'a', rawInput: '', attachments: [], signal: new AbortController().signal })
  assert.deepEqual(sent, ['USE PLUGIN_MANAGER'])
})

test('a failed paint still delivers the command body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'status', 'description: Status.', 'Body.')
  const sent = []
  const definition = commandDefinition(readCommand(join(root, 'status.md')), (agent, text) => sent.push(text), undefined, {
    paint: async () => { throw new Error('no surface') },
  })
  definition.handler({ agent: 'a', rawInput: '', attachments: [], signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sent[0], 'Body.')
})

test('commandDefinition submits the rendered body and reports success', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'login', 'description: Auth.\nargument-hint: "[--alias]"', 'Log in with $ARGUMENTS.')
  const sent = []
  const definition = commandDefinition(readCommand(join(root, 'login.md')), (agent, text) => sent.push([agent, text]))
  const result = definition.handler({ agent: 'agent-1', rawInput: ' --alias dev', attachments: [], signal: new AbortController().signal })
  assert.deepEqual(result, { kind: 'success' })
  assert.deepEqual(sent, [['agent-1', 'Log in with --alias dev.']])
  assert.deepEqual(definition.input, { hint: '[--alias]' })
})

test('registerCommands degrades loudly without a command registry', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'login', 'description: Auth.')
  const warnings = []
  const count = registerCommands({}, discoverCommands(root), () => {}, message => warnings.push(message))
  assert.equal(count, 0)
  assert.match(warnings[0], /ctx\.commands is unavailable/u)
})

test('registerCommands registers each command through ctx.effect', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  command(root, 'a', 'description: A.')
  command(root, 'b', 'description: B.')
  const names = []
  const ctx = {
    effect: fn => fn(),
    commands: { register: definition => { names.push(definition.name); return () => {} } },
  }
  assert.equal(registerCommands(ctx, discoverCommands(root), () => {}), 2)
  assert.deepEqual(names, ['a', 'b'])
})
