import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { mcpRow } from '../mcp.js'

const root = join(import.meta.dirname, '..', '..')

test('the pilot patch declares MCP scripts portably', () => {
  const text = readFileSync(join(root, 'salesforce-development', 'cordis.patch.yml'), 'utf8')
  assert.ok(!/[A-Za-z]:\\/u.test(text), 'absolute Windows path leaked into the patch')
  assert.match(text, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/sf-mcp-proxy\.bundled\.js/u)
  assert.match(text, /\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/sf-lsp-host\.bundled\.js/u)
})

test('no generated patch carries a machine-specific path', () => {
  for (const slug of ['integration', 'agentforce-adlc', 'salesforce-code-quality']) {
    const text = readFileSync(join(root, slug, 'cordis.patch.yml'), 'utf8')
    assert.ok(!/[A-Za-z]:\\/u.test(text), `${slug} patch carries an absolute path`)
  }
})

test('mcpRow expands the plugin-root placeholder before validating', () => {
  const row = mcpRow(
    'x',
    { type: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/a.js'] },
    { provider: 'p', root: '/srv/plugin', config: {}, warn: () => {}, skipScriptCheck: true },
  )
  assert.equal(row.config.args[0], '/srv/plugin/scripts/a.js')
})
