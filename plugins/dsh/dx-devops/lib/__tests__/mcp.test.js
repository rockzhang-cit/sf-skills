/**
 * MCP declarations -> `@deepseek-ai/dsh-mcp-client` rows.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mcpRow, mcpRows, optInEnabled, serverRowId } from '../mcp.js'

const ROOT = 'C:/repo/plugins/builder/salesforce-development'

const DECLARATION = Object.freeze({
  mcpServers: {
    'salesforce-metadata-experts': {
      type: 'stdio',
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/sf-mcp-proxy.bundled.js', 'metadata-experts'],
    },
    'salesforce-headless-360': {
      type: 'stdio',
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/sf-headless-360-optin.js', '${CLAUDE_PLUGIN_ROOT}/scripts/sf-mcp-proxy.bundled.js'],
      env: { SF_HEADLESS_360_ENABLED: '${user_config.headless_360_enabled}' },
    },
  },
})

/** A `.mcp.json` whose scripts all exist: the check is the only filter left. */
const PRESENT = { declaration: DECLARATION, warn() {} }

test('mcpRows expands the plugin root and the user config', () => {
  const rows = mcpRows(ROOT, { headless_360_enabled: 'disabled' }, { ...PRESENT, skipScriptCheck: true })
  assert.deepEqual(rows.map(row => row.id), ['salesforce-development-mcp-metadata-experts'])
  const [row] = rows
  assert.equal(row.name, '@deepseek-ai/dsh-mcp-client')
  assert.equal(row.config.transport, 'stdio')
  assert.equal(row.config.command, 'node')
  assert.deepEqual(row.config.args, [`${ROOT}/scripts/sf-mcp-proxy.bundled.js`, 'metadata-experts'])
  assert.deepEqual(row.config.env, {})
})

test('an opt-in server mounts only when enabled, with the config in its env', () => {
  const on = mcpRows(ROOT, { headless_360_enabled: 'enabled' }, { ...PRESENT, skipScriptCheck: true })
  assert.deepEqual(on.map(row => row.id), [
    'salesforce-development-mcp-metadata-experts',
    'salesforce-development-mcp-headless-360',
  ])
  assert.deepEqual(on[1].config.env, { SF_HEADLESS_360_ENABLED: 'enabled' })
  assert.equal(optInEnabled('salesforce-headless-360', { headless_360_enabled: 'disabled' }), false)
  assert.equal(optInEnabled('salesforce-metadata-experts', {}), true)
})

test('a server whose script is missing is dropped with a warning', () => {
  const warnings = []
  const rows = mcpRows('/nowhere', {}, { declaration: DECLARATION, warn: message => warnings.push(message) })
  assert.deepEqual(rows, [])
  // The opt-in server is off by default, so only the always-on one is checked.
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /script ".*sf-mcp-proxy\.bundled\.js" is missing; row not mounted/u)
})

test('mcpRow refuses a transport it cannot mount', () => {
  const warnings = []
  const row = mcpRow('x', { type: 'sse', command: 'node' }, { provider: 'sf-x', root: ROOT, config: {}, warn: m => warnings.push(m) })
  assert.equal(row, undefined)
  assert.match(warnings[0], /transport "sse" is not supported/u)
})

test('row ids read once, not three times', () => {
  assert.equal(serverRowId('sf-salesforce-development', 'salesforce-lsp'), 'salesforce-development-mcp-lsp')
  assert.equal(serverRowId('foo', 'bar'), 'foo-mcp-bar')
})

test('an unreadable .mcp.json warns and mounts nothing', () => {
  const warnings = []
  assert.deepEqual(mcpRows('/nowhere', {}, { warn: m => warnings.push(m) }), [])
  assert.match(warnings[0], /could not read/u)
})
