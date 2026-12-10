/**
 * The hook layer: command expansion, argv rewriting, and what a hook's output
 * means.
 *
 * These pin the four defects a first-round test of `experience-lwc` surfaced on
 * Windows. All four were silent — the hook ran against a path that did not
 * exist, or its answer was discarded — so each test asserts the *observable*
 * outcome (the file is found, the interpreter is present, the score reaches the
 * model) rather than the internal spelling that happened to be convenient.
 *
 * @module dsh-sf-skills-test-hooks
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { buildPayload, dshText, hookArgv, parseDecision, pythonCommand, runHook, toolResponse } from '../hooks.js'
import { conditionHolds, expandCommand, hookEnv, hookText, matcherAdmits, runSpecs, splitCommand } from '../lifecycle.js'

const dshRoot = join(import.meta.dirname, '..', '..')
const upstream = join(dshRoot, '..', '..', 'plugins', 'builder')

/**
 * The `hooks` object of one upstream plugin.
 * @param slug - the `plugins/builder` directory name.
 * @returns the parsed `plugin.json` hooks.
 */
function upstreamHooks(slug) {
  const manifest = JSON.parse(readFileSync(join(upstream, slug, '.claude-plugin', 'plugin.json'), 'utf8'))
  return manifest.hooks ?? {}
}

/**
 * Every upstream hook command in the repository.
 * @returns `[{ slug, event, command }]` in directory order.
 */
function allUpstreamCommands() {
  const out = []
  for (const slug of ['salesforce-development', 'experience-lwc', 'agentforce-adlc']) {
    for (const [event, groups] of Object.entries(upstreamHooks(slug))) {
      for (const group of groups) {
        for (const hook of group.hooks ?? []) {
          if (typeof hook.command === 'string') out.push({ slug, event, command: hook.command })
        }
      }
    }
  }
  return out
}

test('expandCommand substitutes a path a filesystem can resolve', () => {
  // The defect: `JSON.stringify(root)` escaped every backslash, so a Windows
  // path arrived as `C:\\Users\\...`. `existsSync` tolerates that on Windows,
  // which is why the guards stayed green while every spawned hook failed.
  const root = join(dshRoot, 'salesforce-development', 'plugin')
  const expanded = expandCommand('"${CLAUDE_PLUGIN_ROOT}"/scripts/sf-context detect', root)
  const argv = splitCommand(expanded)
  // `join` normalises the `/` the upstream wrote between root and tail, which
  // is the one separator that legitimately stays as written.
  assert.deepEqual(argv, [join(root, 'scripts', 'sf-context'), 'detect'])
  assert.ok(!argv[0].includes('\\\\\\\\'), 'a backslash was escaped into the path')
})

test('expandCommand keeps a daily-use path intact, quotes and all', () => {
  const root = join(dshRoot, 'experience-lwc', 'plugin')
  const command = 'python3 "${CLAUDE_PLUGIN_ROOT}/skills/experience-lwc-generate/scripts/post-tool-validate.py"'
  const argv = splitCommand(expandCommand(command, root))
  assert.deepEqual(argv, ['python3', join(root, 'skills', 'experience-lwc-generate', 'scripts', 'post-tool-validate.py')])
  assert.ok(existsSync(argv[1]), `expanded path does not exist: ${argv[1]}`)
})

test('expandCommand survives a root containing a quote', () => {
  // A path may not contain a backslash-escapable quote on Windows, but the
  // tokenizer must not lose the argument if one ever appears on POSIX.
  const root = join(dshRoot, 'od"d')
  const argv = splitCommand(expandCommand('"${CLAUDE_PLUGIN_ROOT}"/x.py', root))
  assert.deepEqual(argv, [join(root, 'x.py')])
})

test('every upstream hook resolves to a program that exists on disk', () => {
  // Run against the upstream plugin directory, which is where the hook command
  // is authored; a generated bundle copies it, so a path that resolves here
  // resolves there too — provided `snapshotPlugin` copies the directory it
  // lives in, which `publish.test.js` pins separately.
  for (const { slug, event, command } of allUpstreamCommands()) {
    const root = join(upstream, slug)
    const argv = splitCommand(expandCommand(command, root))
    assert.ok(argv.length > 0, `${slug}/${event}: "${command}" split into nothing`)
    // The program is what `hookArgv` decided to run, which for the
    // `sf-context`/`lsp-precheck` shims is a rewritten module rather than a
    // token the upstream command line contains.
    const runnable = hookArgv(argv, process.platform)
    const program = runnable.find(token => /\.(?:py|js|mjs|cjs|cmd|exe)$/iu.test(token)) ?? runnable[0]
    assert.ok(!program.includes('${'), `${slug}/${event}: placeholder not expanded: ${program}`)
    // `sf-context` has no extension upstream; the rewrite supplies `.py`, so a
    // bare shim name is the one case that legitimately does not exist as-is.
    if (!/\.(?:py|js|mjs|cjs|cmd|exe)$/iu.test(program)) continue
    assert.ok(existsSync(program), `${slug}/${event}: "${command}" points at a missing file: ${program}`)
  }
})

test('hookArgv runs a .py hook through the platform launcher', () => {
  const script = join(upstream, 'experience-lwc', 'skills', 'experience-lwc-generate', 'scripts', 'post-tool-validate.py')
  // Windows has no `.py` file association, so spawning it directly fails with
  // "not a valid application for this OS platform"; `py -3` is the spelling
  // that works there, `python3` elsewhere.
  assert.deepEqual(hookArgv([script], 'win32'), ['py', '-3', script])
  assert.deepEqual(hookArgv([script], 'linux'), ['python3', script])
})

test('hookArgv replaces an upstream python3 rather than stacking on it', () => {
  const script = join(dshRoot, 'experience-lwc', 'plugin', 'skills', 'x.py')
  for (const platform of ['win32', 'linux']) {
    // Upstream spells it `python3 "<root>/x.py"`; the launcher must not become
    // `py -3 python3 x.py`.
    assert.deepEqual(hookArgv(['python3', script], platform), [...pythonCommand(platform), script])
    assert.deepEqual(hookArgv([pythonCommand(platform)[0], script], platform), [...pythonCommand(platform), script])
  }
})

test('hookArgv leaves the earlier rewrites alone', () => {
  const root = join(dshRoot, 'salesforce-development', 'plugin')
  assert.deepEqual(hookArgv([join(root, 'scripts', 'sf-context'), 'detect'], 'win32'), ['py', '-3', join(root, 'scripts', 'sf_context.py'), 'detect'])
  assert.deepEqual(hookArgv([join(root, 'bin', 'lsp-precheck')], 'win32'), ['node', join(root, 'bin', 'lsp-precheck.bundled.js')])
  assert.deepEqual(
    hookArgv([join(root, 'scripts', 'sf-deploy-gate'), 'prod-check'], 'win32'),
    ['node', join(dshRoot, 'lib', 'deploy-gate-cli.js'), 'prod-check'],
  )
})

test('matcherAdmits maps the native pwsh spelling onto PowerShell', () => {
  assert.equal(matcherAdmits('PowerShell', 'Bash', 'pwsh'), true)
  assert.equal(matcherAdmits('PowerShell', 'Bash', 'powershell'), true)
  assert.equal(matcherAdmits('PowerShell', 'Bash', 'bash'), false)
  assert.equal(matcherAdmits('Bash', 'Bash', 'pwsh'), true)
  assert.equal(matcherAdmits('Edit|Write|MultiEdit', 'Edit', 'edit'), true)
})

test('hookEnv sets both headless spellings', () => {
  const enabled = hookEnv({ headless_360_enabled: 'enabled' }, '/plugin')
  assert.equal(enabled.SF_HEADLESS_360_ENABLED, '1')
  assert.equal(enabled.CLAUDE_PLUGIN_OPTION_HEADLESS_360_ENABLED, 'enabled')
  const disabled = hookEnv({ headless_360_enabled: 'disabled' }, '/plugin')
  assert.equal(disabled.SF_HEADLESS_360_ENABLED, '0')
  assert.equal(disabled.CLAUDE_PLUGIN_OPTION_HEADLESS_360_ENABLED, 'disabled')
})

test('a PostToolUse advisory reaches the model, not the log', () => {
  // The 165-point SLDS score is the whole point of `post-tool-validate.py`, and
  // it travels in `output` — a field `parseDecision` used to drop entirely.
  const score = '📊 Score: 165/165\n✅ No SLDS issues found!'
  const decision = parseDecision(JSON.stringify({ continue: true, output: score }))
  assert.equal(decision.message, score)
  assert.equal(decision.deny, false, 'an advisory must never block')
  // `runSpecs` delivers through `hookText`, which reads the same field.
  assert.equal(hookText(JSON.stringify({ continue: true, output: score })), score)
})

test('hookText prefers the advisory field and drops an empty answer', () => {
  // `output` wins: it is the assessment the hook computed, and a hook that set
  // both meant the model to see the assessment.
  assert.equal(hookText(JSON.stringify({ continue: true, output: 'o', systemMessage: 's' })), 'o')
  assert.equal(hookText(JSON.stringify({ continue: true, systemMessage: 's' })), 's')
  assert.equal(hookText(JSON.stringify({ hookSpecificOutput: { additionalContext: 'c' } })), 'c')
  assert.equal(hookText(JSON.stringify({ continue: true })), '', 'a no-op answer is not context')
  assert.equal(hookText('plain prose'), 'plain prose', 'a hook that prints prose meant all of it')
  assert.equal(hookText(''), '')
})

test('tool_response is the object Claude Code sends, not the raw content', () => {
  // `platform-soql-query/scripts/post-tool-validate.py` starts with
  // `tool_response.get("success", True)`. Handing it the content array's
  // string form raised `'list' object has no attribute 'get'` on *every* tool
  // call, and the hook reported it as "⚠️ Hook error: …" instead of validating.
  const response = toolResponse({ content: [{ type: 'text', text: 'validated 3 queries' }], isError: false })
  assert.equal(typeof response, 'object', 'a hook calls .get on this')
  assert.equal(response.success, true)
  assert.equal(response.stdout, 'validated 3 queries')
  assert.equal(toolResponse({ content: 'plain', isError: true }).success, false)
  assert.equal(toolResponse({ content: [{ type: 'text', text: 'boom' }], isError: true }).stderr, 'boom')
  // An absent result is still a dict: `.get` must never see undefined either.
  assert.equal(toolResponse({}).success, true)
  assert.deepEqual(buildPayload({ event: 'PostToolUse', toolResponse: response }).tool_response, response)
})

test('a PostToolUse hook delivers its advisory to the model', async () => {
  // The score was computed and thrown away: the PostToolUse branch called
  // `run(...)` and dropped the result, while every other event delivered its
  // texts. Claude Code shows this output to the model; without it the 165-point
  // SLDS assessment had no reader.
  const listeners = []
  const injected = []
  // `dsh-agent-loop` puts `inject` on the agent itself, not on an `agent.inbox`.
  const agent = { session: { header: { cwd: 'C:\\p' } }, inject: message => injected.push(message) }
  const ctx = {
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
    effect: fn => fn(),
    agents: { get: () => agent },
    shell: fakeShell(JSON.stringify({ continue: true, output: '📊 Score: 165/165' })).shell,
  }
  const source = join(upstream, 'experience-lwc')
  const { applyLifecycle } = await import(pathToFileURL(join(dshRoot, 'experience-lwc', 'lifecycle.js')).href)
  const hooks = { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'node tool.js' }] }] }
  applyLifecycle(ctx, { source, config: {}, hooks, warn: () => {}, logger: {} })
  const feed = listeners.find(entry => entry.name === 'session/event')
  const session = { id: 's1' }
  feed.fn(session, { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'edit', arguments: '{"file_path":"x.js"}' } })
  feed.fn(session, { type: 'tool/result', seq: 2, time: 2, data: { message: { callId: 'c1', isError: false, content: [] } } })
  await new Promise(resolveHook => setTimeout(resolveHook, 80))
  assert.equal(injected.length, 1, 'the advisory never reached the model')
  const text = (injected[0].content ?? []).map(block => block.text).join('')
  assert.match(text, /165\/165/u)
})

test('a deny still denies, with its reason', () => {
  const blocked = parseDecision(JSON.stringify({
    hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'production org' },
  }))
  assert.deepEqual(blocked, { deny: true, reason: 'production org', message: '', stop: false })
  assert.equal(parseDecision(JSON.stringify({ decision: 'block', reason: 'destructive' })).reason, 'destructive')
})

test('parseDecision reads a PreToolUse advisory from additionalContext', () => {
  const decision = parseDecision(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'ADVICE' },
  }))
  assert.equal(decision.deny, false)
  assert.equal(decision.message, 'ADVICE')
})

test('dshText flattens plugin-qualified commands without touching URLs', () => {
  assert.equal(dshText('Run /salesforce-development:status now.'), 'Run /status now.')
  assert.equal(dshText('`/salesforce-development:plugin-install demo`'), '`/plugin-install demo`')
  assert.equal(dshText('See https://example.com/a:b'), 'See https://example.com/a:b')
  assert.equal(hookText(JSON.stringify({ continue: true, systemMessage: 'Run /salesforce-development:status' })), 'Run /status')
})

test('conditionHolds matches Bash prefixes and edit-path globs', () => {
  assert.equal(conditionHolds('Bash(sf project deploy *)', 'Bash', 'sf project deploy start'), true)
  assert.equal(conditionHolds('Bash(sf project deploy *)', 'Bash', 'sf org list'), false)
  assert.equal(conditionHolds('Edit(force-app/**)', 'Edit', '', 'C:/p/force-app/main/x.cls'), true)
  assert.equal(conditionHolds('Edit(force-app/**)', 'Edit', '', 'C:/p/src/other.cls'), false)
  assert.equal(conditionHolds('MultiEdit(force-app/**)', 'Edit', '', 'force-app/main/x.cls'), true)
  assert.equal(conditionHolds('Edit(force-app/**)', 'Read', '', 'force-app/main/x.cls'), false)
})

/**
 * A stand-in for `ctx.shell` that records what it was asked to run.
 * @param stdout - what the fake program prints.
 * @returns `{ shell, calls }`.
 */
function fakeShell(stdout) {
  const calls = []
  return {
    calls,
    shell: {
      resolve: spec => spec,
      execute: async spec => {
        calls.push(spec)
        return { result: async () => ({ exitCode: 0, stdout: { text: stdout }, stderr: { text: '' } }) }
      },
    },
  }
}

test('runSpecs runs a hook through ctx.shell, not a bare spawn', async () => {
  // The defect: `lifecycle.js` never passed a `spawn`, so `runHook` answered
  // "no spawn available" with exitCode null, `runSpecs` read that as a quiet
  // non-event, and *every* lifecycle hook in every bundle stayed silent. The
  // host denies piped spawns under its file sandbox, so the shell service is
  // the only seam that can work.
  const score = JSON.stringify({ continue: true, output: '📊 Score: 165/165' })
  const { shell, calls } = fakeShell(score)
  const spec = { event: 'PostToolUse', matcher: 'Write|Edit', condition: '', command: 'py -3 x.py', argv: ['py', '-3', 'x.py'] }
  const { texts } = await runSpecs([spec], { hook_event_name: 'PostToolUse' }, { shell, root: 'C:\\p', config: {} })
  assert.equal(calls.length, 1, 'the hook was never executed')
  assert.equal(calls[0].stdin, JSON.stringify({ hook_event_name: 'PostToolUse' }), 'stdin was not the payload')
  assert.deepEqual(texts, ['📊 Score: 165/165'], 'the score did not reach the model')
})

test('the shell path rewrites argv through hookArgv first', async () => {
  // `runHook` applies `hookArgv` internally; the shell path must do the same
  // or the shell is handed `python3 x.py`, which Windows cannot start — the
  // very failure the port exists to prevent.
  const script = join(upstream, 'experience-lwc', 'skills', 'experience-lwc-generate', 'scripts', 'post-tool-validate.py')
  const { shell, calls } = fakeShell('{}')
  const spec = { event: 'PostToolUse', matcher: '', condition: '', command: `python3 "${script}"`, argv: ['python3', script] }
  await runSpecs([spec], {}, { shell, root: '', config: {} })
  assert.equal(calls.length, 1)
  const expected = [pythonCommand(process.platform), script].flat()
  assert.equal(calls[0].command, expected.join(' '))
  assert.ok(!calls[0].command.startsWith('python3 '), 'the upstream interpreter was not replaced')
})

test('a tool/call event carries its fields under data, not at the top level', async () => {
  // Captured from the running host: a `session/event` is `{ type, seq, time,
  // data }` and the tool's own fields live in `data`. The bundle read
  // `event.callId` / `event.name` / `event.arguments`, so every call keyed on
  // `undefined`, every tool name was the empty string, no matcher ever
  // admitted it, and every PreToolUse and PostToolUse hook stayed dormant —
  // mounted, listening, and never invoked.
  const listeners = []
  const delivered = []
  const ctx = {
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
    effect: fn => fn(),
    agents: { get: () => undefined },
    shell: fakeShell('{}').shell,
  }
  const source = join(upstream, 'experience-lwc')
  // `applyLifecycle` is the bundle-level wiring, not the shared `lib` module.
  const { applyLifecycle } = await import(pathToFileURL(join(dshRoot, 'experience-lwc', 'lifecycle.js')).href)
  const hooks = {
    PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'node tool.js' }] }],
  }
  const mounted = applyLifecycle(ctx, { source, config: {}, hooks, warn: () => {}, logger: {} })
  assert.equal(mounted, 1)

  const feed = listeners.find(entry => entry.name === 'session/event')
  assert.ok(feed !== undefined, 'no session/event listener was registered')

  // The exact payload shape the host delivered.
  const session = { id: 'session-x' }
  feed.fn(session, {
    type: 'tool/call',
    seq: 1,
    time: 1,
    data: { turn: 1, step: 1, callId: 'call_1', name: 'edit', arguments: '{"file_path":"a.js"}' },
  })

  let observed = 0
  const original = ctx.shell.execute
  ctx.shell.execute = async spec => {
    observed += 1
    return original(spec)
  }
  feed.fn(session, {
    type: 'tool/result',
    seq: 2,
    time: 2,
    data: { turn: 1, step: 1, message: { callId: 'call_1', isError: false, content: [] } },
  })
  // The hook runs asynchronously; give the promise chain one turn.
  await new Promise(resolveHook => setTimeout(resolveHook, 50))
  assert.equal(observed, 1, 'the PostToolUse hook did not run for a real tool/call event')
})

test('runSpecs says so when a hook cannot start', async () => {
  const warnings = []
  const { shell } = fakeShell('')
  shell.execute = async () => ({ result: async () => ({ exitCode: null, stdout: { text: '' }, stderr: { text: '' } }) })
  const spec = { event: 'PostToolUse', matcher: '', condition: '', command: 'py -3 x.py', argv: ['py', '-3', 'x.py'] }
  await runSpecs([spec], {}, {
    shell,
    root: 'C:\\p',
    config: {},
    logger: { warn: message => warnings.push(message) },
  })
  // Silence was the defect: a hook that never ran must not look like a hook
  // that had nothing to say.
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /exited null/u)
})

test('runSpecs without a shell falls back to the injected spawn', async () => {
  const calls = []
  const spawn = (command, args) => {
    calls.push([command, ...args])
    const listeners = {}
    const child = {
      stdout: { on: (event, fn) => { listeners.stdout = fn } },
      stderr: { on: () => {} },
      stdin: { on: () => {}, end: () => {} },
      on: (event, fn) => { listeners[event] = fn },
    }
    setImmediate(() => {
      listeners.stdout?.(Buffer.from(JSON.stringify({ continue: true, output: 'ok' })))
      listeners.close?.(0, null)
    })
    return child
  }
  const spec = { event: 'PostToolUse', matcher: '', condition: '', command: 'x', argv: ['node', 'x.js'] }
  const { texts } = await runSpecs([spec], {}, { spawn, root: '', config: {} })
  assert.deepEqual(calls, [['node', 'x.js']])
  assert.deepEqual(texts, ['ok'])
})
