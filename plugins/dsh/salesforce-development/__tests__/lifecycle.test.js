/**
 * The prompt hooks must not feed themselves.
 *
 * `agent/inbox/inserted` is emitted for every splice — the one `inject` performs
 * included. A UserPromptSubmit hook that prints a context banner therefore
 * re-entered its own listener on every delivery, and the first session to use it
 * printed the banner, the discovery overview and the plugin recommendations
 * dozens of times until nothing else could run. This pins the property that was
 * missing: one user prompt runs the hook once and delivers once.
 *
 * @module dsh-sf-skills-test-lifecycle
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dshRoot = join(import.meta.dirname, '..', '..')
const bundle = join(dshRoot, 'salesforce-development')
const source = join(bundle, 'plugin')

/**
 * A host whose `inject` re-emits `agent/inbox/inserted` the way DSH does.
 * @param options - `{ program }` decides what the hooks print.
 * @returns `{ ctx, agent, seen }`.
 */
async function host(options = {}) {
  const listeners = []
  const seen = { hookRuns: 0, deliveries: 0, kinds: [] }
  const shell = {
    resolve: spec => spec,
    execute: async () => {
      seen.hookRuns += 1
      const text = options.program?.() ?? JSON.stringify({ continue: true, systemMessage: 'CONTEXT' })
      return { result: async () => ({ exitCode: 0, timedOut: false, stdout: { text }, stderr: { text: '' } }) }
    },
  }
  const agent = {
    id: 'session-1',
    session: { id: 'session-1', header: { cwd: source } },
    inject(message) {
      seen.deliveries += 1
      seen.kinds.push(message.source.kind)
      if (seen.deliveries > 25) throw new Error('hook re-entered itself')
      // DSH emits this synchronously for every splice, delivery included.
      for (const listener of listeners.filter(entry => entry.name === 'agent/inbox/inserted')) {
        listener.fn({ agent, message })
      }
    },
    followup: undefined,
  }
  const ctx = {
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
    effect: fn => fn(),
    agents: { get: () => agent },
    shell,
  }
  return { ctx, agent, listeners, seen }
}

test('one user prompt runs the prompt hook once and delivers once', async () => {
  const { applyLifecycle } = await import(pathToFileURL(join(bundle, 'lifecycle.js')).href)
  const hooks = JSON.parse(readFileSync(join(source, '.claude-plugin', 'plugin.json'), 'utf8')).hooks
  const { ctx, agent, listeners, seen } = await host()
  applyLifecycle(ctx, { source, config: {}, hooks, warn: () => {}, logger: {} })

  const feed = listeners.filter(entry => entry.name === 'agent/inbox/inserted')
  assert.equal(feed.length, 1, 'exactly one prompt listener')
  feed[0].fn({ agent, message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'welcome' }] } })
  await new Promise(resolve => setTimeout(resolve, 400))

  // The two prompt events declare the same prompt-dispatch; the port collapses
  // them so one user prompt runs the hook once.
  assert.equal(seen.hookRuns, 1, `the hook ran ${seen.hookRuns} times for one prompt`)
  assert.equal(seen.deliveries, 1, `delivered ${seen.deliveries} times for one prompt`)
  assert.ok(
    seen.kinds.every(kind => kind !== 'user'),
    'a delivered context message must not claim the user source, or it re-runs the prompt hooks',
  )
})

test('a delivered message does not start a second hook run', async () => {
  const { applyLifecycle } = await import(pathToFileURL(join(bundle, 'lifecycle.js')).href)
  const hooks = JSON.parse(readFileSync(join(source, '.claude-plugin', 'plugin.json'), 'utf8')).hooks
  const { ctx, agent, listeners, seen } = await host()
  applyLifecycle(ctx, { source, config: {}, hooks, warn: () => {}, logger: {} })
  const feed = listeners.filter(entry => entry.name === 'agent/inbox/inserted')[0]

  // A delivery arriving on its own — the shape the host produces after inject.
  feed.fn({ agent, message: { source: { kind: 'injected' }, content: [{ type: 'text', text: 'CTX' }] } })
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(seen.hookRuns, 0, 'an injected message must not run the prompt hooks')
})

test('SessionStart runs for compact and resume, not only startup', async () => {
  const { applyLifecycle } = await import(pathToFileURL(join(bundle, 'lifecycle.js')).href)
  const hooks = JSON.parse(readFileSync(join(source, '.claude-plugin', 'plugin.json'), 'utf8')).hooks
  for (const startSource of ['startup', 'resume', 'compact']) {
    const { ctx, agent, listeners, seen } = await host()
    applyLifecycle(ctx, { source, config: {}, hooks, warn: () => {}, logger: {} })
    const created = listeners.find(entry => entry.name === 'agent/created')
    assert.equal(typeof created?.fn, 'function')
    created.fn({ agent, source: startSource })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.ok(seen.hookRuns >= 1, `${startSource} ran no SessionStart hook`)
  }
})
