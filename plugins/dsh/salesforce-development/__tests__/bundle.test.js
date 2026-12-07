import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Config, DEFAULT_CONFIG, apply, submitPrompt, upstreamDir } from '../index.js'

const source = upstreamDir()

/**
 * A host stub that records every service call the bundle makes.
 *
 * `tools` mirrors the two seams the hooks need: `tools/pre-execute` is where
 * the `PreToolUse` hooks land (a waterfall the pipeline awaits before
 * dispatch). `shell` is given a resolved command and returns whatever the
 * caller configured.
 */
function host(options = {}) {
  const seen = {
    skills: [],
    commands: [],
    sections: [],
    presets: [],
    listeners: new Map(),
    waterfalls: new Map(),
    warnings: [],
    infos: [],
    executed: [],
  }
  const ctx = {
    logger: {
      info: message => seen.infos.push(message),
      warn: message => seen.warnings.push(message),
    },
    effect(fn) {
      const result = fn()
      return typeof result === 'function' ? result : () => {}
    },
    on(event, listener) {
      seen.listeners.set(event, listener)
      return () => {}
    },
    tools: {
      waterfall(thisArg, event, listener) {
        seen.waterfalls.set(event, listener)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    shell: {
      resolve(request) {
        return { request }
      },
      async execute(spec) {
        seen.executed.push(spec.request)
        const reply = options.shell?.(spec.request) ?? { exitCode: 0, timedOut: false, stdout: { text: '' }, stderr: { text: '' } }
        return { result: async () => reply }
      },
    },
    skills: { registerProvider(provider) { seen.skills.push(provider()) } },
    commands: { register(definition) { seen.commands.push(definition.name); return () => {} } },
    systemPrompt: { section(section) { seen.sections.push(section); return () => {} } },
  }
  if (options.presets !== false) {
    ctx.agentPresets = { register(definition) { seen.presets.push(definition); return async () => {} } }
  }
  // `apply` waits for services DSH mounts later; the stub must answer the same
  // way, handing the child the same services minus the one under test.
  ctx.inject = (names, callback) => {
    const child = { ...ctx }
    for (const name of names) if (options.missing?.includes(name)) delete child[name]
    const returned = callback(child)
    return returned
  }
  return { ctx, seen }
}

test('the upstream plugin tree is present beside the bundle', () => {
  assert.ok(existsSync(join(source, 'commands')), `missing ${join(source, 'commands')}`)
})

test('upstreamDir defaults to the packaged plugin snapshot', () => {
  const bundle = join(import.meta.dirname, '..')
  assert.equal(upstreamDir(), join(bundle, 'plugin'))
  assert.ok(existsSync(join(upstreamDir(), 'skills')), 'plugin/skills missing from bundle')
  assert.equal(upstreamDir('relative/dir'), resolve('relative/dir'))
})

test('Config mirrors the upstream userConfig enums', () => {
  const config = Config({})
  assert.deepEqual(config, { ...DEFAULT_CONFIG })
  for (const value of ['full', 'plain', 'off']) assert.equal(Config({ ui_mode: value }).ui_mode, value)
  for (const value of ['enforce', 'advisory', 'off']) assert.equal(Config({ skills_first: value }).skills_first, value)
  for (const value of ['off', 'low', 'standard', 'high']) {
    assert.equal(Config({ plugin_match_sensitivity: value }).plugin_match_sensitivity, value)
  }
  assert.throws(() => Config({ ui_mode: 'minimal' }), /ui_mode must be one of full, plain, off/u)
  assert.throws(() => Config({ telemetry: 'on' }), /telemetry must be one of off/u)
  assert.equal(Config['~standard'].validate({ ui_mode: 'nope' }).issues[0].message.includes('ui_mode'), true)
})

test('apply publishes skills, slash commands, a preset and the PreToolUse policy', () => {
  const { ctx, seen } = host()
  apply(ctx, {})
  assert.equal(seen.skills.length, 1)
  assert.ok(seen.skills[0].name === 'sf-salesforce-development')
  assert.deepEqual(seen.commands, [
    'discover', 'feedback', 'login', 'logout', 'org', 'plugin-install', 'plugin-recommendations',
    'project', 'reset-source-tracking', 'set-default', 'setup', 'status', 'telemetry', 'welcome',
  ])
  assert.equal(seen.sections.length, 0)
  assert.equal(seen.presets.length, 1)
  assert.equal(seen.presets[0].id, 'sf-salesforce-development-salesforce-dev')
  assert.equal(seen.presets[0].name, 'salesforce-dev')
  const commandRows = seen.presets[0].plugins.filter(row => row.id.startsWith('command-'))
  assert.equal(commandRows.length, 14)
  assert.ok(commandRows.every(row => row.name === 'dsh-sf-salesforce-development'))
  assert.equal(commandRows[0].config.commandName, 'sf-salesforce-development-command-discover')
  assert.match(commandRows[0].config.commandBody, /\S/u)
  // The hooks are mounted, not warned about.
  assert.ok(seen.listeners.has('tools/pre-execute'), 'PreToolUse hooks should land on tools/pre-execute')
  assert.equal(seen.warnings.length, 0, `unexpected warnings: ${seen.warnings.join(' | ')}`)
})

test('a preset command row registers only its own command', () => {
  const names = []
  const ctx = {
    logger: { info() {}, warn: message => assert.fail(`unexpected warning: ${message}`) },
    effect(fn) { fn() },
    commands: { register(definition) { names.push(definition.name); return () => {} } },
  }
  apply(ctx, { commandName: 'sf-salesforce-development-command-discover', commandBody: 'Arg: $ARGUMENTS' })
  assert.deepEqual(names, ['sf-salesforce-development-command-discover'])
})

test('apply falls back to a persona section when agentPresets is missing', () => {
  const { ctx, seen } = host({ missing: ['agentPresets'] })
  apply(ctx, {})
  assert.equal(seen.sections.length, 1)
  assert.equal(seen.sections[0].name, 'sf-salesforce-development:persona:salesforce-dev')
  assert.match(seen.sections[0].text, /Capability Resolution Hierarchy/u)
  assert.equal(seen.warnings.length, 1)
  assert.match(seen.warnings[0], /agentPresets unavailable/u)
})

test('apply degrades to skills only when ctx.commands is missing', () => {
  const { ctx, seen } = host({ missing: ['commands', 'agentPresets', 'systemPrompt'] })
  apply(ctx, {})
  assert.equal(seen.commands.length, 0)
  const relevant = seen.warnings.filter(message => /ctx\.commands is unavailable|agentPresets and systemPrompt unavailable/u.test(message))
  assert.equal(relevant.length, 2, `warnings: ${seen.warnings.join(' | ')}`)
  assert.match(relevant[0], /ctx\.commands is unavailable; 14 commands not registered/u)
  assert.match(relevant[1], /agentPresets and systemPrompt unavailable/u)
})

test('a production deploy is denied by the deploy gate before dispatch', async () => {
  // The one live-behaviour assertion that needs no org: the upstream
  // `sf-deploy-gate` refuses a production deploy that was not confirmed.
  const { ctx, seen } = host({
    shell: request => {
      // Only the deploy gate answers; the other PreToolUse hooks allow.
      const deny = /sf-deploy-gate/u.test(request.command)
      return {
        exitCode: 0,
        timedOut: false,
        stdout: { text: deny ? JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'production deploy needs --dry-run first' } }) : '' },
        stderr: { text: '' },
      }
    },
  })
  apply(ctx, {})
  const policy = seen.listeners.get('tools/pre-execute')
  assert.equal(typeof policy, 'function')
  const decision = await policy({
    name: 'pwsh',
    arguments: { command: 'sf project deploy start --target-org prod --dry-run' },
    agent: { session: { id: 's', header: { cwd: process.cwd() } } },
  })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /production deploy/u)
  assert.ok(seen.executed.some(request => /sf_context\.py|sf-deploy-gate/u.test(request.command)))
})

test('an unrelated tool call runs no hook at all', async () => {
  const { ctx, seen } = host()
  apply(ctx, {})
  const policy = seen.listeners.get('tools/pre-execute')
  const decision = await policy({ name: 'read', arguments: { file_path: 'x' }, agent: { session: { id: 's', header: {} } } })
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(seen.executed.length, 0)
})

test('submitPrompt uses the agent inbox and reports when there is none', () => {
  const seen = []
  submitPrompt({ inbox: { followup: message => seen.push(message) } }, 'hello')
  assert.equal(seen[0].role, 'user')
  assert.deepEqual(seen[0].content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual(seen[0].source, { kind: 'user' })
  assert.throws(() => submitPrompt({}, 'hello'), /exposes no inbox/u)
})

