/**
 * The command painter: which invocations expect a surface, and how the
 * `UserPromptExpansion` payload reaches the upstream script.
 *
 * @module dsh-sf-skills-test-paint
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { PAINT_PLUGIN, paintExpected, runCommandPaint } from '../paint.js'

const source = join(import.meta.dirname, '..', 'plugin')

test('paintExpected covers the painter table and discovery modes', () => {
  for (const command of ['welcome', 'status', 'org', 'project']) {
    assert.equal(paintExpected(command, ''), true, command)
  }
  assert.equal(paintExpected('discover', ''), true)
  assert.equal(paintExpected('discover', 'next'), true)
  assert.equal(paintExpected('discover', "what's next"), true)
  assert.equal(paintExpected('discover', 'overview'), true)
  assert.equal(paintExpected('discover', '--json'), false)
  assert.equal(paintExpected('discover', 'journey inspect'), false)
  assert.equal(paintExpected('login', ''), false)
})

test('runCommandPaint sends the expansion payload and strips ANSI', async () => {
  let request
  const ctx = {
    logger: { warn() {} },
    shell: {
      resolve: spec => { request = spec; return spec },
      execute: async () => ({
        result: async () => ({
          exitCode: 0,
          timedOut: false,
          stdout: { text: JSON.stringify({ continue: true, systemMessage: '\n\u001b[32mSURFACE\u001b[0m' }) },
          stderr: { text: '' },
        }),
      }),
    },
  }
  const text = await runCommandPaint(ctx, {
    source,
    config: {},
    command: 'status',
    args: '',
    cwd: process.cwd(),
    sessionId: 'session-1',
  })
  assert.equal(text, 'SURFACE')
  const payload = JSON.parse(request.stdin)
  assert.equal(payload.hook_event_name, 'UserPromptExpansion')
  assert.equal(payload.expansion_type, 'slash_command')
  assert.equal(payload.command_name, `${PAINT_PLUGIN}:status`)
  assert.equal(payload.command_args, '')
  assert.equal(payload.session_id, 'session-1')
  assert.match(request.command, /prompt-dispatch/u)
})

test('runCommandPaint is silent without a shell service', async () => {
  assert.equal(await runCommandPaint({}, { source, command: 'status' }), '')
})
