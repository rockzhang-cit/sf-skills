/**
 * The deploy gate's decisions, pinned without an org.
 *
 * `sf` is stubbed so a production bucket can be asserted offline: the real
 * classifier runs against fixtures, the CLI runner is replaced. This is the
 * regression that keeps the gate denying a production deploy — the behaviour
 * that used to be lost silently on a host without Bash.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { join } from 'node:path'

import { decideDestructive, decideProdCheck, classifyOrgJson } from '../deploy-gate.js'

/**
 * The bundle's script directory, where `sf_shim.py` lives.
 *
 * It has to be absolute: the confirmation helper puts it on `sys.path`, and a
 * relative entry resolves against the test runner's directory, not this file's.
 */
const SCRIPT_DIR = join(import.meta.dirname, '..', '..', 'salesforce-development', 'plugin', 'scripts')

/** A `{ result: org }` document for one bucket. */
function orgFixture(instanceUrl, extra = {}) {
  return JSON.stringify({ result: { instanceUrl, ...extra } })
}

/** A payload naming a shell command. */
function shell(command) {
  return JSON.stringify({ tool_name: 'Bash', tool_input: { command } })
}

/** An `sf` runner that reports one static org list. */
function stubSf(orgListJson) {
  return args => {
    if (args[0] === 'org' && args[1] === 'list') return orgListJson
    return ''
  }
}

const PROD_LIST = JSON.stringify({
  result: { nonScratchOrgs: [{ alias: 'prod-org', username: 'prod@example.com', instanceUrl: 'https://na1.salesforce.com' }] },
})

const SANDBOX_LIST = JSON.stringify({
  result: { nonScratchOrgs: [{ alias: 'sbx', username: 'sbx@example.com', instanceUrl: 'https://x--sb.sandbox.my.salesforce.com', isSandbox: true }] },
})

/** A Python runner that answers with a fixture, so no interpreter is needed. */

test('the classifier separates production from every non-production bucket', () => {
  assert.equal(classifyOrgJson(orgFixture('https://na1.salesforce.com')), 'production')
  assert.equal(classifyOrgJson(orgFixture('https://x--sb.sandbox.my.salesforce.com', { isSandbox: true })), 'sandbox')
  assert.equal(classifyOrgJson(orgFixture('https://x.scratch.my.salesforce.com', { isScratch: true })), 'scratch')
  assert.equal(classifyOrgJson(orgFixture('https://orgfarm-1.develop.my.salesforce.com')), 'trial')
  assert.equal(classifyOrgJson('{"result":{}}'), 'unknown')
})

test('a production deploy without confirmation is denied', () => {
  const response = decideProdCheck({
    payload: shell('sf project deploy start'),
    commandString: 'sf project deploy start',
    scriptDir: SCRIPT_DIR,
    matched: false,
    targetSet: true,
    target: 'prod-org',
    runSf: stubSf(PROD_LIST),
  })
  assert.equal(response.hookSpecificOutput?.permissionDecision, 'deny')
  assert.match(response.hookSpecificOutput.permissionDecisionReason, /Production org/u)
})

test('a production deploy carrying CONFIRM_PROD=1 is allowed', () => {
  const command = 'CONFIRM_PROD=1 sf project deploy start'
  const response = decideProdCheck({
    payload: shell(command),
    commandString: command,
    scriptDir: SCRIPT_DIR,
    matched: false,
    targetSet: true,
    target: 'prod-org',
    runSf: stubSf(PROD_LIST),
  })
  assert.equal(response.hookSpecificOutput, undefined)
  assert.equal(response.continue, true)
  assert.match(response.systemMessage, /explicit confirmation present/u)
})

test('a sandbox deploy is allowed without confirmation', () => {
  const response = decideProdCheck({
    payload: shell('sf project deploy start --target-org sbx'),
    commandString: 'sf project deploy start --target-org sbx',
    scriptDir: SCRIPT_DIR,
    matched: false,
    targetSet: true,
    target: 'sbx',
    runSf: stubSf(SANDBOX_LIST),
  })
  assert.equal(response.hookSpecificOutput, undefined)
  assert.match(response.systemMessage, /non-production, allowing deploy/u)
})

test('a destructive deploy to production is denied even when confirmed', () => {
  const command = 'CONFIRM_PROD=1 sf project deploy start --manifest destructiveChanges.xml'
  const response = decideProdCheck({
    payload: shell(command),
    commandString: command,
    scriptDir: SCRIPT_DIR,
    matched: false,
    targetSet: true,
    target: 'prod-org',
    runSf: stubSf(PROD_LIST),
  })
  assert.equal(response.hookSpecificOutput?.permissionDecision, 'deny')
  assert.match(response.hookSpecificOutput.permissionDecisionReason, /destructive deploy/u)
})

test('a production project delete is denied', () => {
  const response = decideDestructive({
    payload: shell('sf project delete --target-org prod-org'),
    commandString: 'sf project delete --target-org prod-org',
    scriptDir: SCRIPT_DIR,
    matched: false,
    targetSet: true,
    target: 'prod-org',
    runSf: stubSf(PROD_LIST),
  })
  assert.equal(response.hookSpecificOutput?.permissionDecision, 'deny')
  assert.match(response.hookSpecificOutput.permissionDecisionReason, /never allowed on Production/u)
})

test('a command that is not a deploy is left alone', () => {
  const response = decideProdCheck({
    payload: shell('ls -la'),
    commandString: 'ls -la',
    scriptDir: SCRIPT_DIR,
    matched: false,
    targetSet: false,
    runSf: stubSf(PROD_LIST),
  })
  assert.deepEqual(response, { continue: true })
})

test('a bundle without sf_shim.py still reads a literal --target-org', () => {
  // The generator copies the shared `lib/` into every bundle, so a bundle whose
  // upstream declares no PreToolUse hook still carries this gate. Bundled with
  // the parse, the missing `sf_shim` import answered "unresolved" — the value an
  // ambiguous flag also produces — and the gate denied every deploy while
  // telling the user to fix an argument that was already correct.
  const empty = join(import.meta.dirname, '..', '..', 'lib', 'no-such-shim-here')
  for (const [command, expected] of [
    ['sf project deploy start -o chatdev', 'allow'],
    ['sf project deploy start --target-org chatdev', 'allow'],
    ['sf project delete source -o chatdev', 'allow'],
  ]) {
    const response = decideProdCheck({
      payload: shell(command),
      commandString: command,
      scriptDir: empty,
      matched: false,
      targetSet: false,
      runSf: stubSf(SANDBOX_LIST),
    })
    assert.equal(response.continue, true, `${command} was denied without sf_shim: ${JSON.stringify(response)}`)
    assert.equal(response.hookSpecificOutput?.permissionDecision, undefined)
    assert.equal(expected, 'allow')
  }
})

test('without sf_shim.py a production-looking org is still denied', () => {
  const empty = join(import.meta.dirname, '..', '..', 'lib', 'no-such-shim-here')
  // The org list has to name the same alias the command passes, or the
  // classifier reports `unknown` and every bucket allows — which is a fact
  // about the fixture, not about the fallback under test.
  const prod = JSON.stringify({
    result: { nonScratchOrgs: [{ alias: 'prod', username: 'prod@example.com', instanceUrl: 'https://na1.salesforce.com' }] },
  })
  const command = 'sf project deploy start -o prod'
  const response = decideProdCheck({
    payload: shell(command),
    commandString: command,
    scriptDir: empty,
    matched: false,
    targetSet: false,
    runSf: stubSf(prod),
  })
  assert.equal(response.hookSpecificOutput?.permissionDecision, 'deny')
})
