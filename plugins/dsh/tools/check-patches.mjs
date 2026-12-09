import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import YAML from 'node:module' // placeholder for lint clarity; real parse below

const root = '.'

/**
 * A minimal YAML reader for the shapes `patchFile` emits: nested block maps,
 * sequences, block scalars and quoted strings. It is deliberately narrow — the
 * checker only needs the plugin rows, not a general parser.
 */
function parsePatch(text) {
  const lines = text.split(/\r?\n/u)
  const rows = []
  let current = null
  let inPlugins = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trimStart()
    if (trimmed.startsWith('#')) continue
    if (trimmed === 'plugins:') { inPlugins = true; continue }
    const m = /^(\s*)- id:\s*(.+)$/u.exec(line)
    if (m !== null && inPlugins) {
      current = { id: m[2].trim(), name: undefined, hasConfig: false, lines: [] }
      rows.push(current)
      continue
    }
    if (current !== null) {
      const nm = /^(\s*)name:\s*(.+)$/u.exec(line)
      if (nm !== null && current.name === undefined) current.name = nm[2].trim().replace(/^["']|["']$/gu, '')
      if (/^\s*config:\s*$/u.test(line)) current.hasConfig = true
      current.lines.push(line)
    }
  }
  return rows
}

function planModeSections(patchText) {
  // A `config:` that opens right under a plan-mode row, then a `section:` inside it.
  const lines = patchText.split(/\r?\n/u)
  let count = 0
  let ok = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes('@deepseek-ai/dsh-plan-mode')) continue
    count += 1
    // Section may be on the same line or within the next few lines.
    const window = lines.slice(i, i + 4).join('\n')
    if (/section:\s*\S/u.test(window) || /section:\s*\|/u.test(window)) ok += 1
  }
  return { count, ok }
}

function mcpServers(patchText) {
  const lines = patchText.split(/\r?\n/u)
  let count = 0
  let ok = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes('@deepseek-ai/dsh-mcp-client')) continue
    count += 1
    const window = lines.slice(i, i + 8).join('\n')
    if (/serverName:\s*\S/u.test(window)) ok += 1
  }
  return { count, ok }
}

let failed = 0
for (const dir of readdirSync(root, { withFileTypes: true })) {
  if (!dir.isDirectory() || dir.name === 'lib' || dir.name === 'tools') continue
  const file = join(root, dir.name, 'cordis.patch.yml')
  if (!existsSync(file)) continue
  const text = readFileSync(file, 'utf8')
  const pm = planModeSections(text)
  const mcp = mcpServers(text)
  const problems = []
  if (pm.ok !== pm.count) problems.push(`plan-mode ${pm.ok}/${pm.count} carry section`)
  if (mcp.ok !== mcp.count) problems.push(`mcp-client ${mcp.ok}/${mcp.count} carry serverName`)
  if (problems.length > 0) {
    failed += 1
    console.log(`FAIL ${dir.name}: ${problems.join('; ')}`)
  } else if (pm.count + mcp.count > 0) {
    console.log(`ok   ${dir.name}: plan-mode ${pm.count}, mcp ${mcp.count}`)
  }
}
console.log(failed === 0 ? '\nall patches carry required config' : `\n${failed} patch(es) still incomplete`)
process.exitCode = failed === 0 ? 0 : 1
