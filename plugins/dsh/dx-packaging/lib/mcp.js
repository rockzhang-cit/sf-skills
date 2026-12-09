import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Upstream MCP servers -> DSH MCP client rows.
 *
 * The upstream plugin declares its servers in `.mcp.json`, with
 * `${CLAUDE_PLUGIN_ROOT}` in the script paths and `${user_config.*}` in the
 * environment. DSH reads neither file, so this module turns the same
 * declarations into `@deepseek-ai/dsh-mcp-client` rows and expands both
 * variables itself.
 *
 * A server whose program is missing from the upstream tree is dropped with a
 * warning instead of being mounted as a row that can only fail: a profile with
 * a broken MCP row logs an error on every start.
 *
 * @module ../lib/mcp
 */

/** Rows that DSH's MCP client accepts as stdio servers. */
const STDIO = 'stdio'

/** Servers that stay off unless the user opts in. */
const OPT_IN = Object.freeze({ 'salesforce-headless-360': 'headless_360_enabled' })

/** The value that switches an opt-in server on. */
const OPT_IN_ON = 'enabled'

/**
 * Expand `${CLAUDE_PLUGIN_ROOT}` and `${user_config.<key>}` in one string.
 * @param value - a value from `.mcp.json`.
 * @param root - the upstream plugin directory.
 * @param config - this plugin's resolved config.
 * @returns the expanded string.
 */
export function expandValue(value, root, config) {
  return String(value)
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/gu, root)
    .replace(/\$\{user_config\.([A-Za-z0-9_]+)\}/gu, (match, key) => {
      const setting = config?.[key]
      return setting === undefined ? '' : String(setting)
    })
}

/**
 * Whether an opt-in server is switched on by the current config.
 * @param name - the server name.
 * @param config - this plugin's resolved config.
 * @returns true when the server should be mounted.
 */
export function optInEnabled(name, config) {
  const key = OPT_IN[name]
  if (key === undefined) return true
  return config?.[key] === OPT_IN_ON
}

/**
 * Row id for one server: DSH ids are kebab-case and unique per profile.
 *
 * The `sf-` prefix is dropped because server names are already
 * `salesforce-*`: `sf-salesforce-development-mcp-salesforce-metadata-experts`
 * is three prefixes for one row.
 * @param provider - the plugin's provider namespace.
 * @param server - the server name from `.mcp.json`.
 * @returns the row id.
 */
export function serverRowId(provider, server) {
  return `${provider.replace(/^sf-/u, '')}-mcp-${server.replace(/^salesforce-/u, '')}`
}

/**
 * Turn one `.mcp.json` server into an MCP client row.
 *
 * `config.serverName` is required by `@deepseek-ai/dsh-mcp-client` and is a
 * different thing from the row `id`: the id is the profile-wide unique row
 * key, while `serverName` is the server's own name, which the client reports
 * in tool names and logs. The row carried no `serverName`, so every converted
 * preset failed to load with "invalid config: ... expected { transport?,
 * serverName: string, ... }". It keeps the `.mcp.json` spelling unmodified.
 * @param server - the server name.
 * @param declaration - its `.mcp.json` object.
 * @param options - `{ provider, root, config, warn }`.
 * @returns the row, or undefined when the row would not start.
 */
export function mcpRow(server, declaration, options) {
  const { provider, root, config, warn } = options
  const skipScriptCheck = options.skipScriptCheck === true
  const rowId = serverRowId(provider, server)
  const transport = declaration?.type ?? STDIO
  if (transport !== STDIO) {
    warn(`MCP server "${server}": transport "${transport}" is not supported; row not mounted`)
    return undefined
  }
  if (typeof declaration?.command !== 'string' || declaration.command === '') {
    warn(`MCP server "${server}": no command declared; row not mounted`)
    return undefined
  }
  const command = expandValue(declaration.command, root, config)
  const args = (declaration.args ?? []).map(arg => expandValue(arg, root, config))
  const env = {}
  for (const [key, value] of Object.entries(declaration.env ?? {})) env[key] = expandValue(value, root, config)
  const script = args.find(arg => /\.(?:c|m)?js$|\.(?:py|exe|cmd)$/u.test(arg))
  if (script !== undefined && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(script)) {
    warn(`MCP server "${server}": script "${script}" is not absolute; row not mounted`)
    return undefined
  }
  if (script !== undefined && !existsSync(script) && !skipScriptCheck) {
    warn(`MCP server "${server}": script "${script}" is missing; row not mounted`)
    return undefined
  }
  return {
    id: rowId,
    name: '@deepseek-ai/dsh-mcp-client',
    config: { transport: STDIO, serverName: server, command, args, env },
  }
}

/**
 * Every MCP row the upstream plugin declares.
 * @param sourceDir - the upstream plugin directory.
 * @param config - this plugin's resolved config.
 * @param options - `{ provider, warn, declaration }`; `declaration` replaces the
 *   file read (tests pass it directly).
 * @returns the rows, in `.mcp.json` order.
 */
export function mcpRows(sourceDir, config, options = {}) {
  const provider = options.provider ?? 'sf-salesforce-development'
  const warn = options.warn ?? (() => {})
  let declaration = options.declaration
  if (declaration === undefined) {
    const file = join(sourceDir, '.mcp.json')
    try {
      declaration = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      warn(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }
  const servers = declaration?.mcpServers
  if (servers === null || typeof servers !== 'object') return []
  const rows = []
  for (const [server, entry] of Object.entries(servers)) {
    if (!optInEnabled(server, config)) continue
    const row = mcpRow(server, entry, {
      provider,
      root: sourceDir,
      config,
      warn,
      skipScriptCheck: options.skipScriptCheck === true,
    })
    if (row !== undefined) rows.push(row)
  }
  return rows
}

