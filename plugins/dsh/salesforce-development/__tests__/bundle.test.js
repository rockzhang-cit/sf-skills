import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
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

test('apply publishes skills, slash commands and the PreToolUse policy', () => {
  const { ctx, seen } = host()
  apply(ctx, {})
  assert.equal(seen.skills.length, 1)
  assert.ok(seen.skills[0].name === 'sf-salesforce-development')
  assert.deepEqual(seen.commands, [
    'discover', 'feedback', 'login', 'logout', 'org', 'plugin-install', 'plugin-recommendations',
    'project', 'reset-source-tracking', 'set-default', 'setup', 'status', 'telemetry', 'welcome',
  ])
  assert.equal(seen.sections.length, 0)
  // This bundle ships `preset-*` rows in `cordis.patch.yml`, so the preset is
  // mounted by the loader and `apply` must NOT register a second copy — that
  // duplicate is what once listed `salesforce-dev` twice in the profile.
  assert.equal(seen.presets.length, 0, 'a declared preset must not also be registered at runtime')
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

test('a missing agentPresets does not warn while the patch declares the preset', () => {
  // The fallback path (persona section + "agentPresets unavailable") only runs
  // when nothing declares the preset. With `preset-*` rows in place the loader
  // owns it, so an absent service is not a degradation and must stay quiet —
  // warning here would report a problem the profile does not have.
  const { ctx, seen } = host({ missing: ['agentPresets'] })
  apply(ctx, {})
  assert.equal(seen.presets.length, 0)
  assert.equal(seen.warnings.length, 0, `unexpected warnings: ${seen.warnings.join(' | ')}`)
})

test('apply degrades to skills only when ctx.commands is missing', () => {
  const { ctx, seen } = host({ missing: ['commands', 'agentPresets', 'systemPrompt'] })
  apply(ctx, {})
  assert.equal(seen.commands.length, 0)
  const relevant = seen.warnings.filter(message => /ctx\.commands is unavailable|agentPresets and systemPrompt unavailable/u.test(message))
  assert.equal(relevant.length, 1, `warnings: ${seen.warnings.join(' | ')}`)
  assert.match(relevant[0], /ctx\.commands is unavailable; 14 commands not registered/u)
})

test('a production deploy is denied by the deploy gate before dispatch', async () => {
  // The one live-behaviour assertion that needs no org: the upstream
  // `sf-deploy-gate` refuses a production deploy that was not confirmed.
  const { ctx, seen } = host({
    shell: request => {
      // Only the deploy gate answers; the other PreToolUse hooks allow. The
      // gate runs as `node .../deploy-gate-cli.js` — `hookArgv` rewrites the
      // Bash shim to its Node driver — so the marker is that file, not the
      // upstream `sf-deploy-gate` name the shim carried.
      const deny = /deploy-gate-cli\.js/u.test(request.command)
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

test('submitPrompt queues a turn through the agent and reports when it cannot', () => {
  // `dsh-agent-loop` puts `followup`/`steer`/`inject` on the driver itself, not
  // on an `agent.inbox`: reaching through `inbox` found nothing and every
  // slash command threw "the invoking agent exposes no inbox".
  const seen = []
  submitPrompt({ followup: message => seen.push(message) }, 'hello')
  assert.equal(seen[0].role, 'user')
  assert.deepEqual(seen[0].content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual(seen[0].source, { kind: 'user' })
  assert.throws(() => submitPrompt({}, 'hello'), /cannot receive a queued turn/u)
})

test('submitPrompt falls back to steer, then inject', () => {
  const seen = []
  submitPrompt({ steer: message => seen.push(message) }, 'welcome')
  assert.deepEqual(seen[0].content, [{ type: 'text', text: 'welcome' }])
  submitPrompt({ inject: message => seen.push(message) }, 'welcome')
  assert.equal(seen.length, 2)
})

test('submitPrompt prefers followup, then steer, then inject', () => {
  const order = []
  const agent = {
    followup: () => order.push('followup'),
    steer: () => order.push('steer'),
    inject: () => order.push('inject'),
  }
  submitPrompt(agent, 'x')
  assert.deepEqual(order, ['followup'])
  submitPrompt({ steer: agent.steer, inject: agent.inject }, 'x')
  assert.deepEqual(order, ['followup', 'steer'])
  submitPrompt({ inject: agent.inject }, 'x')
  assert.deepEqual(order, ['followup', 'steer', 'inject'])
})

test('the upstream plugin-install flow is denied in DSH', async () => {
  const { ctx, seen } = host()
  apply(ctx, {})
  const policy = seen.listeners.get('tools/pre-execute')
  const decision = await policy({
    name: 'pwsh',
    arguments: { command: 'py -3 "C:/x/scripts/sf_context.py" plugin-install demo --accept-proposed' },
    agent: { session: { id: 's', header: { cwd: process.cwd() } } },
  })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /plugin_manager/u)
  assert.equal(seen.executed.length, 0)
})

test('a PreToolUse advisory is injected into the agent', async () => {
  const { ctx, seen } = host({
    shell: () => ({
      exitCode: 0,
      timedOut: false,
      stdout: { text: JSON.stringify({ hookSpecificOutput: { additionalContext: 'ADVICE' } }) },
      stderr: { text: '' },
    }),
  })
  apply(ctx, {})
  const policy = seen.listeners.get('tools/pre-execute')
  const injected = []
  const agent = {
    inject: message => injected.push(message),
    session: { id: 's', header: { cwd: process.cwd() } },
  }
  const decision = await policy({ name: 'pwsh', arguments: { command: 'sf apex run start' }, agent })
  assert.equal(decision.kind, 'allow')
  assert.equal(injected.length, 1)
  assert.equal(injected[0].source.kind, 'injected')
  assert.match(injected[0].content[0].text, /ADVICE/u)
  // The Bash and PowerShell groups declare the same advisory; it must run once.
  const advisoryRuns = seen.executed.filter(request => /skills-first-advisory/u.test(request.command)).length
  assert.equal(advisoryRuns, 1, `the advisory ran ${advisoryRuns} times`)
})

test('the generated preset persona speaks DSH, not Claude Code', () => {
  const patch = readFileSync(join(source, '..', 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(patch, /inside Claude Code/u)
  assert.match(patch, /inside DeepSeek Harness \(DSH\)/u)
  assert.doesNotMatch(patch, /Activates automatically/u)
  assert.match(patch, /Select this preset in a Salesforce project/u)
})

