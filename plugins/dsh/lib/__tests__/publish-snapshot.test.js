import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..')

test('the pilot snapshot carries the resources it reads', () => {
  const snapshot = join(root, 'salesforce-development', 'plugin')
  for (const entry of ['.claude-plugin/plugin.json', 'skills', '.mcp.json', 'scripts/sf-mcp-proxy.bundled.js']) {
    assert.ok(existsSync(join(snapshot, entry)), `plugin/${entry} missing`)
  }
})

test('a generated bundle snapshot carries skills and commands', () => {
  const snapshot = join(root, 'integration', 'plugin')
  assert.ok(existsSync(join(snapshot, 'skills')), 'plugin/skills missing')
  assert.ok(existsSync(join(snapshot, '.claude-plugin', 'plugin.json')), 'plugin/.claude-plugin/plugin.json missing')
})

test('the snapshot stays inside the package', () => {
  const snapshot = join(root, 'integration', 'plugin')
  assert.ok(!existsSync(join(snapshot, '..', '..', '..', 'plugin')), 'snapshot leaked outside the bundle')
})

test('the snapshot ships the LSP host and its vendored server', () => {
  const snapshot = join(root, 'salesforce-development', 'plugin')
  for (const entry of ['bin/sf-lsp-host.bundled.js', 'vendor/apex-ls/dist/server.node.js']) {
    assert.ok(existsSync(join(snapshot, entry)), `plugin/${entry} missing`)
  }
})
