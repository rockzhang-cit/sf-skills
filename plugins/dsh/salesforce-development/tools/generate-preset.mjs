/**
 * Generate the bundle's patch file from the upstream plugin.
 *
 * An agent preset is a Cordis composition, so it has to exist before the
 * profile activates — which means it cannot be built at runtime. This script
 * renders `cordis.patch.yml` from the upstream `agents/*.md` and `plugin.json`
 * fields and is rerun whenever the upstream agent changes (`npm run build:preset`,
 * also part of `prepack`).
 *
 * @module ./generate-preset
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverAgents, dshBody, dshDescription, presetPlugins } from '../../lib/agents.js'
import { mcpRows } from '../../lib/mcp.js'
import { patchFile } from '../../lib/yaml.js'
import { snapshotPlugin, pluginIdentity, readManifest } from '../../tools/dsh-convert/generate.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const bundleDir = resolve(here, '..', '..', 'salesforce-development')
const upstream = resolve(here, '..', '..', '..', '..', 'plugins', 'builder', 'salesforce-development')

/**
 * The MCP options the generated preset carries.
 *
 * A row's `config` is applied when the row mounts, so an opt-in server that is
 * written into the patch with `headless_360_enabled: disabled` could never be
 * switched on from the profile. Opt-in servers therefore reach the preset only
 * when this script is told to include them (`--headless-360`), and the
 * non-opt-in servers are always included.
 * @param argv - the script's arguments.
 * @returns `{ headless_360_enabled }`.
 */
export function mcpConfig(argv = []) {
  return { headless_360_enabled: argv.includes('--headless-360') ? 'enabled' : 'disabled' }
}

/**
 * Build the patch rows for every agent found upstream.
 * @param sourceDir - upstream plugin directory.
 * @param bundle - the bundle directory, for the relative module names.
 * @param options - `{ mcp }` overrides for the preset's MCP options.
 * @returns `{ rows, unmapped, mcp }`.
 */
export function presetPatchRows(sourceDir, bundle = bundleDir, options = {}) {
  const agents = discoverAgents(join(sourceDir, 'agents'))
  const mcp = { ...mcpConfig(), ...(options.mcp ?? {}) }
  // A preset row's `name` is resolved as a module id inside the installed
  // profile, so it must be the published package name. The bare
  // `dsh-sf-salesforce-development` this row used to carry matched no installed
  // module, and the whole preset failed with
  // "skill-provider (dsh-sf-salesforce-development): never started".
  const identity = pluginIdentity(readManifest(sourceDir)?.manifest)
  // Every server that is not opt-in, so a preset session can reach the org.
  const mcpRowList = mcpRows(sourceDir, { headless_360_enabled: 'enabled' }, { warn: () => {} })
    .filter(row => !row.id.endsWith('-headless-360') || mcp.headless_360_enabled === 'enabled')
  const unmapped = []
  const rows = agents.map((agent, index) => {
    // The preset persona is the whole system prompt of that agent; rewrite the
    // upstream "inside Claude Code" opening before it reaches DSH.
    const rewritten = { ...agent, body: dshBody(agent.body) }
    const { plugins, unmapped: missing } = presetPlugins(rewritten, {
      rows: [
        ...mcpRowList,
        { id: 'skill-provider', name: identity.pkg, config: { ...mcp, ...(agent.skills?.length ? { skills: agent.skills } : {}) } },
      ],
    })
    for (const tool of missing) unmapped.push(`${agent.name}: ${tool}`)
    return {
      id: `preset-${agent.name}`,
      name: './preset.js',
      config: {
        id: agent.name,
        name: agent.name,
        description: dshDescription(agent.description),
        order: 100 + index,
        plugins,
      },
    }
  })
  void bundle
  return { rows, unmapped, mcp, mcpRowList }
}

/**
 * Rewrite absolute paths under `sourceDir` into `${CLAUDE_PLUGIN_ROOT}`.
 *
 * The patch is generated inside one checkout but installed on another machine,
 * so a path that names this machine would never resolve there. Upstream's own
 * `.mcp.json` already writes `${CLAUDE_PLUGIN_ROOT}/scripts/...`, and
 * `lib/mcp.js` expands that placeholder at mount time.
 * @param row - one patch row.
 * @param sourceDir - the upstream plugin directory that the paths point into.
 * @returns the row with portable MCP arguments.
 */
export function portableRow(row, sourceDir) {
  const args = row?.config?.args
  if (!Array.isArray(args)) return row
  // `resolve` yields `C:\dir` while the MCP rows are built from
  // `import.meta.url`, which yields `C:/dir`: compare on one separator.
  const prefix = resolve(sourceDir).replaceAll('\\', '/')
  return {
    ...row,
    config: {
      ...row.config,
      args: args.map(arg => typeof arg === 'string' && arg.replaceAll('\\', '/').startsWith(prefix)
        ? `\${CLAUDE_PLUGIN_ROOT}/${arg.slice(prefix.length).replace(/^[\\/]/u, '').replaceAll('\\', '/')}`
        : arg),
    },
  }
}

/**
 * Render and write `cordis.patch.yml`.
 * @param sourceDir - upstream plugin directory.
 * @returns the file contents written.
 */
export function writePresetPatch(sourceDir = upstream, argv = []) {
  const { rows, unmapped, mcp, mcpRowList } = presetPatchRows(sourceDir, bundleDir, { mcp: mcpConfig(argv) })
  // The MCP rows are embedded inside each `preset-*` row's plugin list, so a
  // top-level walk would miss them: rewrite the rows where they are built.
  const portable = rows.map(row => ({
    ...row,
    config: Array.isArray(row.config?.plugins)
      ? { ...row.config, plugins: row.config.plugins.map(entry => portableRow(entry, sourceDir)) }
      : row.config,
  }))
  snapshotPlugin(upstream, bundleDir)
  const text = patchFile(portable, [
    'GENERATED by tools/generate-preset.mjs from the upstream agent files.',
    'Rerun `npm run build:preset` after changing ../../builder/salesforce-development/agents.',
    '',
    'The `preset-*` rows register the upstream agent as a DSH agent preset: the',
    'agent body becomes the persona, and its tool list becomes the row flags.',
    '',
    `MCP servers in the preset: ${mcpRowList.map(row => row.id).join(', ') || 'none'}`,
    `Headless 360: ${mcp.headless_360_enabled} (rerun with --headless-360 to include it)`,
    '',
    `Unmapped upstream tools (no DSH tool, so no row): ${unmapped.length === 0 ? 'none' : unmapped.join(', ')}`,
  ])
  const file = join(bundleDir, 'cordis.patch.yml')
  writeFileSync(file, text)
  return file
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!existsSync(upstream)) throw new Error(`upstream plugin not found at ${upstream}`)
  const file = writePresetPatch(upstream, process.argv.slice(2))
  process.stdout.write(`wrote ${file}\n`)
}

