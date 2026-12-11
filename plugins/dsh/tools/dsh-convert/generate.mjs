/**
 * Generate a DSH plugin bundle from one upstream Claude Code plugin.
 *
 * Claude Code plugins are data (skills, commands, agents, hooks, MCP servers);
 * a DSH plugin is a module that claims those data through DSH services. This
 * script bridges the two per upstream plugin, in three outputs:
 *
 * - a prebuilt `cordis.patch.yml` for the data DSH needs *before* activation
 *   (agent presets, MCP servers). It is generated, not assembled at runtime,
 *   because a preset must exist when the profile activates.
 * - a per-plugin bundle (`index.js` + `package.json` + locale) that publishes
 *   the skills, commands, agent presets and hook rows at runtime.
 * - a row listing in the generated bundle README, so a converted plugin says
 *   which upstream capabilities have no DSH counterpart.
 *
 * Run `node dsh/tools/dsh-convert/generate.mjs` from the checkout root, or
 * `dsh:generate` from any bundle. `--plugin <name>` regenerates one plugin;
 * `--pilot` reruns the hand-built `salesforce-development` generator.
 *
 * @module ./generate
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverAgents, dshBody, dshDescription, presetPlugins, personaSection } from '../../lib/agents.js'
import { discoverCommands } from '../../lib/commands.js'
import { mcpRows } from '../../lib/mcp.js'
import { patchFile } from '../../lib/yaml.js'
import { discoverSkills } from '../../lib/skills.js'

const here = dirname(fileURLToPath(import.meta.url))
const dshRoot = resolve(here, '..', '..')
const repo = resolve(dshRoot, '..', '..')
const upstreamRoot = join(repo, 'plugins', 'builder')

/** The plugin hand-built in `dsh/salesforce-development`: it owns its patch. */
export const PILOT = 'salesforce-development'

/** Must match `COMMAND_NAME` in `@deepseek-ai/dsh-commands`. */
export const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u

/**
 * The version every bundle publishes under, replaced by the release tag.
 *
 * Upstream carries a different version per Claude plugin, but the bundles
 * ship as one family from one tag: a DSH bundle that pulled in a sibling of
 * another vintage would fail on exactly this kind of skew, and the release
 * workflow publishes all 22 from a single `dsh-vX.Y.Z`. The tag is the single
 * source of truth, so this value only matters before the first release.
 *
 * A re-run of this generator rewrites every `package.json` from this constant,
 * so it is also the worktree's only version: bump it here and re-run, never
 * hand-edit one bundle's version, or the next `node
 * dsh/tools/dsh-convert/generate.mjs` puts the family back in disagreement.
 */
export const BUNDLE_VERSION = '0.4.3'

/**
 * Registry names for a bundle's commands.
 *
 * A converted bundle registers the upstream command names on the host
 * registry. Only `<plugin>:<name>` (the spelling a preset session uses) has
 * to be derived, and Claude command names may hold characters a DSH name may
 * not.
 * @param records - records from `discoverCommands`.
 * @param plugin - upstream plugin name.
 * @returns source name to namespaced name.
 */
export function commandNames(records, plugin) {
  const names = new Map()
  for (const record of records) {
    const namespaced = `${plugin}:${record.name}`.replace(/[^A-Za-z0-9:_-]+/gu, '-').toLowerCase()
    names.set(record.name, namespaced.replace(/^[^a-z]+/u, '') || namespaced)
  }
  return names
}

/**
 * Read one upstream plugin's manifest.
 * @param pluginDir - the upstream plugin directory.
 * @returns `{ manifest, file }` or undefined when the manifest is unreadable.
 */
export function readManifest(pluginDir) {
  const file = join(pluginDir, '.claude-plugin', 'plugin.json')
  if (!existsSync(file)) return undefined
  try {
    return { manifest: JSON.parse(readFileSync(file, 'utf8')), file }
  } catch {
    return undefined
  }
}

/**
 * Upstream capabilities that DSH receives through a different mechanism, so a
 * converted bundle does not silently drop them.
 * @param pluginDir - the upstream plugin directory.
 * @param manifest - its `.claude-plugin/plugin.json`.
 * @returns an array of `{ kind, detail }` notes.
 */
export function portNotes(pluginDir, manifest) {
  const notes = []
  if (manifest?.hooks !== undefined && Object.keys(manifest.hooks).length > 0) {
    notes.push({
      kind: 'hooks',
      detail: `${Object.keys(manifest.hooks).length} event(s) in plugin.json: PreToolUse hooks become tools/pre-execute policy, other events become agent/session listeners`,
    })
  }
  if (existsSync(join(pluginDir, '.mcp.json'))) {
    notes.push({ kind: 'mcp', detail: '.mcp.json: servers become @deepseek-ai/dsh-mcp-client rows in cordis.patch.yml' })
  }
  if (existsSync(join(pluginDir, 'hooks', 'codex-hooks.json'))) {
    notes.push({ kind: 'hooks', detail: 'hooks/codex-hooks.json targets Codex, not Claude Code: not converted' })
  }
  if (existsSync(join(pluginDir, 'shared', 'hooks'))) {
    notes.push({ kind: 'hooks', detail: 'shared/hooks/*.py are helper scripts copied into the snapshot; they run only when a converted hook command names them' })
  }
  const agentsDir = join(pluginDir, 'agents')
  if (existsSync(agentsDir)) {
    const agent = readdirSync(agentsDir).find(name => name.endsWith('.md'))
    if (agent !== undefined) {
      const head = readFileSync(join(agentsDir, agent), 'utf8')
      const named = /^skills:\s*(.+)$/mu.exec(head)
      if (named !== null) {
        notes.push({
          kind: 'agents',
          detail: `agents/${agent} declares \`skills: ${named[1].trim()}\`: the preset's skill-provider row carries that list, so the preset publishes only those skills`,
        })
      }
    }
  }
  return notes
}

/**
 * The derived plugin identity for one upstream plugin.
 *
 * The `sf-` namespace is shared by every converted bundle in this repository,
 * so the provider name, row id and module name stay distinct per plugin.
 * @param manifest - the upstream manifest.
 * @returns `{ slug, provider, pkg, rowId, constant }`.
 */
export function pluginIdentity(manifest) {
  const slug = String(manifest?.name ?? '').trim()
  if (!/^[a-z][a-z0-9-]*$/u.test(slug)) throw new TypeError(`upstream plugin name "${slug}" is not kebab-case`)
  const provider = `sf-${slug}`
  return {
    slug,
    provider,
    pkg: `@rockzhang/dsh-${provider}`,
    rowId: provider,
    constant: provider.replace(/-/gu, '_').toUpperCase(),
  }
}

/**
 * Per-group icon colors: platform, service, experience, dx, industries.
 */
export const ICON_GROUPS = Object.freeze({
  platform: '#0b5cab',
  service: '#0f7f6a',
  experience: '#7a3ea3',
  dx: '#b45f06',
  industries: '#8a6d3b',
})

/**
 * The icon group for one bundle slug.
 * @param slug - the plugin slug.
 * @returns the group name and color.
 */
export function iconGroup(slug) {
  if (/^(consumer-goods|education-cloud)$/u.test(slug)) return { name: 'industries', color: ICON_GROUPS.industries }
  if (/^dx-/u.test(slug)) return { name: 'dx', color: ICON_GROUPS.dx }
  if (/^(experience-|commerce-)/u.test(slug)) return { name: 'experience', color: ICON_GROUPS.experience }
  if (/^service-/u.test(slug)) return { name: 'service', color: ICON_GROUPS.service }
  return { name: 'platform', color: ICON_GROUPS.platform }
}

/**
 * Render one bundle icon: the same frame for every plugin, colored by group.
 * @param slug - the plugin slug.
 * @returns the SVG text.
 */
export function renderIcon(slug) {
  const group = iconGroup(slug)
  const parts = slug.split('-').filter(Boolean)
  const initials = (parts.length > 1 ? parts.map(part => part[0]).join('') : slug.slice(0, 2)).slice(0, 2).toUpperCase()
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" role="img" aria-label="${slug}">`,
    `  <rect width="128" height="128" rx="28" fill="${group.color}"/>`,
    `  <text x="64" y="82" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="52" font-weight="700" fill="#ffffff">${initials}</text>`,
    '</svg>',
    '',
  ].join('\n')
}

/**
 * Render `package.json` for a converted bundle.
 * @param manifest - the upstream manifest.
 * @param identity - from {@link pluginIdentity}.
 * @param files - the bundle-relative files the package ships.
 * @returns the manifest object.
 */
export function bundleManifest(manifest, identity, files) {
  return {
    name: identity.pkg,
    version: BUNDLE_VERSION,
    private: false,
    description: manifest.description ?? identity.slug,
    type: 'module',
    main: 'index.js',
    exports: { '.': './index.js', './locale/*.json': './locale/*.json', './icon': './icon.svg' },
    peerDependencies: { '@deepseek-ai/cordis': '*' },
    engines: { node: '>=22.14.0' },
    repository: { type: 'git', url: 'git+https://github.com/rockzhang-cit/sf-skills.git', directory: `plugins/dsh/${identity.slug}` },
    homepage: 'https://github.com/rockzhang-cit/sf-skills/tree/main/plugins/dsh#readme',
    bugs: { url: 'https://github.com/rockzhang-cit/sf-skills/issues' },
    dsh: {
      bundle: {
        patch: './cordis.patch.yml',
      },
    },
    files,
    license: manifest.license ?? 'Apache-2.0',
  }
}

/**
 * Render the bundle's `index.js`.
 *
 * The module is identical for every plugin except its identity constants: the
 * conversion rules live in `dsh/lib`, and a per-plugin file that repeated them
 * would drift from every other bundle the first time a rule changed.
 * @param manifest - the upstream manifest.
 * @param identity - from {@link pluginIdentity}.
 * @returns the module source.
 */
export function renderIndex(manifest, identity) {
  return `/**
 * ${identity.pkg}: the ${identity.slug} Claude Code plugin, converted.
 *
 * GENERATED by dsh/tools/dsh-convert/generate.mjs from
 * plugins/builder/${identity.slug}/. Upstream edits need a regenerate; the
 * conversion rules live in the shared dsh/lib modules.
 *
 * @module ${identity.pkg}
 */

import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverAgents, personaSection } from './lib/agents.js'
import { discoverCommands, registerCommands } from './lib/commands.js'
import { discoverSkills, filterSkills, getSkill, toProviderItems } from './lib/skills.js'
import { declaredRoot, projectScoped, projectScopedText } from './lib/project-scope.js'

import { applyPreToolUseGuards } from './guards.js'
import { applyLifecycle } from './lifecycle.js'

/** Plugin name reported in diagnostics and row ids. */
export const name = '${identity.pkg}'

/** Services this plugin publishes into; all of them arrive after loading. */
export const inject = ['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents']

/** The skill namespace this bundle owns. */
export const PROVIDER = '${identity.provider}'

/** Skill rank: a bundle's own skills outrank generic ones. */
export const RANK = 600

/** Upstream plugin, relative to the repository root. */
export const UPSTREAM = 'plugins/builder/${identity.slug}'

/** The configuration the upstream \`userConfig\` does not have. */
export const DEFAULT_CONFIG = Object.freeze({
  sourceDir: undefined,
})

/**
 * The repository root this bundle lives in.
 *
 * Only valid inside a checkout: an installed package has no \`plugins/builder\`
 * three levels up. Runtime code must use {@link pluginRoot}.
 * @returns the absolute path.
 */
export function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
}

/**
 * The upstream resources this bundle ships beside \`index.js\`.
 * @returns the absolute path.
 */
export function pluginRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), 'plugin')
}

/**
 * The upstream plugin directory.
 * @param configured - an explicit \`sourceDir\`.
 * @returns the absolute path.
 */
export function upstreamDir(configured) {
  return configured === undefined ? pluginRoot() : resolve(String(configured))
}

/**
 * Validate one configuration value.
 * @param value - the row's config.
 * @returns the resolved config.
 */
export function resolveConfig(value) {
  const raw = value ?? {}
  if (raw.sourceDir !== undefined && typeof raw.sourceDir !== 'string') {
    throw new TypeError('${identity.pkg}: "sourceDir" must be a string')
  }
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills) || raw.skills.some(skill => typeof skill !== 'string' || skill === '')) {
      throw new TypeError('${identity.pkg}: "skills" must be a list of non-empty strings')
    }
  }
  return { sourceDir: raw.sourceDir, skills: raw.skills }
}

/**
 * The plugin's configuration schema.
 * @param value - the row's config.
 * @returns the resolved config.
 */
export function Config(value) {
  return Object.freeze(resolveConfig(value))
}

Object.defineProperty(Config, '~standard', {
  enumerable: true,
  value: Object.freeze({
    version: 1,
    vendor: name,
    validate: value => {
      try {
        return { value: Config(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error), path: [] }] }
      }
    },
  }),
})

/**
 * Registry names for this bundle's commands in a preset session.
 * @param records - records from \`discoverCommands\`.
 * @returns source name to \`<plugin>:<name>\` as DSH spells it.
 */
function commandNamesOf(records) {
  const names = new Map()
  for (const record of records) {
    const namespaced = \`\${UPSTREAM.split('/').at(-1)}:\${record.name}\`
      .replace(/[^A-Za-z0-9:_-]+/gu, '-')
      .toLowerCase()
    names.set(record.name, namespaced.replace(/^[^a-z]+/u, '') || namespaced)
  }
  return names
}

/**
 * Deliver a slash command's rendered body as the user's next turn.
 * @param agent - the invoking agent.
 * @param text - the rendered prompt.
 */
export function submitPrompt(agent, text) {
  // The delivery methods live on the agent itself, not on an \`agent.inbox\`:
  // \`dsh-agent-loop\`'s driver exposes \`followup\` (queue a new turn), \`steer\`
  // (next step) and \`inject\` (next step, no wake). Reaching through
  // \`agent.inbox\` found nothing, so every command threw. \`followup\` is the
  // right one here: a slash command asks for a completed turn, and it wakes
  // the driver, which \`inject\` deliberately does not.
  if (typeof agent?.followup === 'function') {
    agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
    return
  }
  if (typeof agent?.steer === 'function') {
    agent.steer({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
    return
  }
  if (typeof agent?.inject === 'function') {
    agent.inject({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
    return
  }
  throw new Error(\`\${name}: the invoking agent cannot receive a queued turn\`)
}


/**
 * Register this bundle's contributions on the host context.
 * @param ctx - the plugin's Cordis context.
 * @param rawConfig - plugin configuration.
 */
export function apply(ctx, rawConfig) {
  const config = Config(rawConfig)
  const warn = message => ctx.logger?.warn?.(\`\${name}: \${message}\`)
  const logger = ctx.logger
  const source = upstreamDir(config.sourceDir)

  if (!existsSync(source)) {
    warn(\`upstream plugin not found at \${source}; nothing published\`)
    return
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents'], child => {
      if (typeof child.effect === 'function') child.effect(() => publish(child, source, config, warn, logger))
      else publish(child, source, config, warn, logger)
    })
    return
  }
  publish(ctx, source, config, warn, logger)
}

/**
 * Publish skills, commands, agent personas and hooks.
 * @param ctx - the plugin context.
 * @param source - the upstream plugin directory.
 * @param config - the resolved config.
 * @param warn - logger sink for degradations.
 * @param logger - the context logger.
 */
function publish(ctx, source, config, warn, logger) {
  const skillsDir = join(source, 'skills')
  const discovered = discoverSkills(skillsDir, PROVIDER, file => warn(\`skipped skill "\${file}"\`))
  const records = filterSkills(discovered, config.skills, skill => warn(\`skill filter names "\${skill}", which this bundle does not publish\`))
  // A command-only plugin ships no skills directory; that is not a defect.
  if (discovered.length === 0 && existsSync(skillsDir)) warn(\`no skills found under \${skillsDir}\`)
  else if (discovered.length > 0 && records.length === 0) warn(\`skill filter matched none of the \${discovered.length} skills\`)
  if (records.length > 0) {
    // Published only inside a Salesforce DX project. A profile serves every
    // project on the machine, so a global catalog would spend thousands of
    // tokens of Salesforce instructions in a session that is not about
    // Salesforce. \`SF_SFDX_PROJECT_ROOT\` names one project; the scope check
    // compares the session's directory against it rather than trusting that
    // the variable is set.
    const always = typeof config.sourceDir === 'string' && config.sourceDir !== ''
    const register = () => ctx.skills.registerProvider(() => projectScoped({
      name: PROVIDER,
      list: async () => toProviderItems(records, PROVIDER, RANK),
      get: async candidate => getSkill(records, candidate, PROVIDER, RANK),
    }, { always }))
    if (typeof ctx.effect === 'function') ctx.effect(register)
    else register()
    logger?.info?.(\`\${name}: published \${records.length} skills from \${source}\`)
  }

  const commands = discoverCommands(join(source, 'commands'), file => warn(\`skipped command "\${file}"\`))
  if (typeof ctx.commands?.register === 'function') {
    const names = commandNamesOf(commands)
    const registered = registerCommands(ctx, commands, submitPrompt, warn, record => names.get(record.name), { root: source })
    if (registered > 0) logger?.info?.(\`\${name}: registered \${registered} slash commands\`)
  } else if (commands.length > 0) {
    warn(\`commands: ctx.commands is unavailable; \${commands.length} commands not registered\`)
  }

  const agents = discoverAgents(join(source, 'agents'), file => warn(\`skipped agent "\${file}"\`))
  if (agents.length > 0 && typeof ctx.systemPrompt?.section !== 'function') {
    warn(\`systemPrompt unavailable; \${agents.length} agent personas not published\`)
  }
  if (typeof ctx.systemPrompt?.section === 'function') {
    // The presets themselves are declared in cordis.patch.yml; the persona
    // section keeps an agent's discipline in a session that did not pick it.
    // But a profile serves every project on the machine: publishing that
    // discipline into an unrelated session spends thousands of prompt
    // characters on a role nobody selected. Only an explicit \`sourceDir\` is a
    // deployment-time declaration that this profile serves one project;
    // \`SF_SFDX_PROJECT_ROOT\` is handled inside the scope check.
    const pinned = typeof config.sourceDir === 'string' && config.sourceDir !== ''
    if (pinned) logger?.debug?.(\`\${name}: sourceDir is configured; personas apply to every session\`)
    const declared = declaredRoot()
    if (declared !== undefined) logger?.debug?.(\`\${name}: sessions under \${declared} are in scope regardless of a marker\`)
    for (const agent of agents) {
      const section = personaSection(agent, PROVIDER)
      const register = () => ctx.systemPrompt.section({
        ...section,
        text: projectScopedText(section.text, { always: pinned }),
      })
      if (typeof ctx.effect === 'function') ctx.effect(register)
      else register()
    }
    if (agents.length > 0) logger?.info?.(\`\${name}: published \${agents.length} agent personas\`)
  }

  const hooks = readHooks(source, warn)
  if (hooks !== undefined) {
    try {
      const mounted = applyLifecycle(ctx, { source, config, hooks, warn, logger, owner: name })
      if (mounted > 0) logger?.info?.(\`\${name}: mounted \${mounted} lifecycle hooks\`)
    } catch (error) {
      warn(\`lifecycle hooks could not be mounted: \${error instanceof Error ? error.message : String(error)}\`)
    }
    try {
      const guards = applyPreToolUseGuards(ctx, { source, config, hooks, warn, logger, owner: name })
      if (guards.applied > 0) logger?.info?.(\`\${name}: mounted \${guards.applied} PreToolUse hooks\`)
    } catch (error) {
      warn(\`PreToolUse hooks could not be mounted: \${error instanceof Error ? error.message : String(error)}\`)
    }
  }
}

/**
 * Read the upstream \`hooks\` declaration.
 * @param source - the upstream plugin directory.
 * @param warn - logger sink.
 * @returns the hooks object, or undefined.
 */
function readHooks(source, warn) {
  const file = join(source, '.claude-plugin', 'plugin.json')
  try {
    const hooks = JSON.parse(readFileSync(file, 'utf8'))?.hooks
    return hooks !== undefined && typeof hooks === 'object' && !Array.isArray(hooks) ? hooks : undefined
  } catch (error) {
    warn(\`could not read \${file}: \${error instanceof Error ? error.message : String(error)}\`)
    return undefined
  }
}

`
}

/**
 * The row every converted plugin needs, so a preset session still sees the
 * bundle's skills.
 * @param identity - from {@link pluginIdentity}.
 * @returns the row.
 */
/**
 * The skill provider row a preset mounts.
 *
 * The row carries the agent's `skills:` list when it declares one, so the
 * bundle publishes that subset inside the preset instead of every skill.
 * @param identity - from {@link pluginIdentity}.
 * @param agent - the preset's agent record.
 * @returns the row.
 */
export function providerRow(identity, agent) {
  const config = Array.isArray(agent?.skills) && agent.skills.length > 0 ? { skills: agent.skills } : {}
  return { id: 'skill-provider', name: identity.pkg, config }
}

/**
 * Render the generated `cordis.patch.yml`.
 * @param pluginDir - the upstream plugin directory.
 * @param manifest - its manifest.
 * @param identity - from {@link pluginIdentity}.
 * @param options - `{ publish }`: also insert the bundle's own row.
 * @returns the patch text.
 */
export function renderPatch(pluginDir, manifest, identity, options = {}) {
  const warns = []
  const realWarn = message => warns.push(message)
  const warn = options.warn ?? realWarn
  const mcpConfig = {}
  for (const [key, value] of Object.entries(manifest?.userConfig ?? {})) {
    if (value?.default !== undefined) mcpConfig[key] = value.default
  }
  const agents = discoverAgents(join(pluginDir, 'agents'), file => warn(`skipped agent "${file}"`))
  const mcp = mcpRows(pluginDir, mcpConfig, { provider: identity.provider, warn: () => {} })
  // The bundle's own row is what publishes its skills, commands and hooks,
  // exactly as the pilot's `include:` row does.
  const bundleRow = options.publish === true
    ? [{ id: identity.rowId, name: identity.pkg, config: {} }]
    : []
  const presetRows = agents.map((agent, index) => ({
    id: `preset-${agent.name}`,
    name: './preset.js',
    config: {
      id: agent.name,
      name: agent.name,
      description: dshDescription(agent.description),
      order: 900 + index,
      plugins: presetPlugins({ ...agent, body: dshBody(agent.body) }, { rows: [...mcp, providerRow(identity, agent)].map(row => ({ ...row, id: `${agent.name}-${row.id}` })) }).plugins,
    },
  }))
  const notes = portNotes(pluginDir, manifest)
  const texts = [
    `GENERATED by dsh/tools/dsh-convert/generate.mjs from plugins/builder/${identity.slug}/.`,
    'Rerun `node dsh/tools/dsh-convert/generate.mjs` after changing upstream.',
    '',
    'The `preset-*` rows register each upstream agent as a DSH agent preset:',
    'the agent body becomes the persona, and its tool list becomes row flags.',
    ...(agents.length === 0 ? ['', 'No upstream agent: this bundle publishes skills, commands and hooks only.'] : []),
    '',
    `MCP servers: ${mcp.length === 0 ? 'none' : mcp.map(row => row.id).join(', ')}`,
    `Upstream capabilities mapped elsewhere: ${notes.length === 0 ? 'none' : notes.map(note => `${note.kind} (${note.detail})`).join('; ')}`,
    ...(warns.length === 0 ? [] : ['', ...warns.map(message => `Warning: ${message}`)]),
  ]
  return patchFile([...presetRows, ...bundleRow], texts)
}

/**
 * Render the bundle's README.
 * @param pluginDir - the upstream plugin directory.
 * @param manifest - its manifest.
 * @param identity - from {@link pluginIdentity}.
 * @returns the README markdown.
 */
export function renderReadme(pluginDir, manifest, identity) {
  const skills = discoverSkills(join(pluginDir, 'skills'), identity.provider, () => {})
  const commands = existsSync(join(pluginDir, 'commands')) ? discoverCommands(join(pluginDir, 'commands'), () => {}) : []
  const agents = existsSync(join(pluginDir, 'agents')) ? discoverAgents(join(pluginDir, 'agents'), () => {}) : []
  const notes = portNotes(pluginDir, manifest)
  const lines = [
    `# ${identity.pkg}`,
    '',
    `> GENERATED by \`dsh/tools/dsh-convert/generate.mjs\`. Upstream: \`plugins/builder/${identity.slug}\`.`,
    '',
    `Converts the **${manifest.displayName ?? identity.slug}** Claude Code plugin into a DSH plugin bundle: the same`,
    'skills, commands, agents and hooks, published through DSH services instead of a',
    'Claude Code plugin directory. The bundle ships a generated snapshot of the',
    'upstream resources in `plugin/`; rerun the generator after an upstream edit.',
    '',
    '## What the bundle publishes',
    '',
    `- **${skills.length} skill(s)** as provider \`${identity.provider}\` (rank 600).`,
    `- **${commands.length} slash command(s)**${commands.length === 0 ? ' (upstream declares none)' : `: ${commands.map(command => `\`/${command.name}\``).join(', ')}`}.`,
    `- **${agents.length} agent preset row(s)** in \`cordis.patch.yml\`${agents.length === 0 ? ' (upstream declares none)' : `: ${agents.map(agent => `\`${agent.name}\``).join(', ')}`}.`,
    '- **Hooks** from `.claude-plugin/plugin.json`, mounted by this bundle: `PreToolUse` becomes a `tools/pre-execute` policy, every other event an agent/session listener.',
    '- **MCP servers** from `.mcp.json`, as `@deepseek-ai/dsh-mcp-client` rows (inside the generated preset when there is one).',
    '',
    '## Capabilities DSH receives differently',
    '',
    ...(notes.length === 0 ? ['- None; every upstream declaration has a DSH counterpart.'] : notes.map(note => `- **${note.kind}**: ${note.detail}.`)),
    '',
    '## Install',
    '',
    '```',
    `plugin_manager set_plugin { target: "include:${identity.rowId}", enabled: true }`,
    '```',
    '',
    'The row mounts this bundle; `application: "applied"` and `fiberPhase: "active"`',
    'mean it is running.',
    '',
  ]
  return lines.join('\n')
}

/**
 * The upstream entries a bundle mirrors.
 *
 * `shared` is not optional: `agentforce-adlc` declares its PreToolUse and
 * PostToolUse hooks as `"${CLAUDE_PLUGIN_ROOT}/shared/hooks/scripts/*.py"`, so a
 * snapshot without it ships hook commands pointing at files that were never
 * copied — and the guard silently allows every call it was meant to gate.
 *
 * Exported so `snapshot-fresh.test.js` compares exactly the tree this writes,
 * rather than a second list that drifts from it.
 */
export const snapshotEntries = Object.freeze([
  '.claude-plugin', '.mcp.json', 'skills', 'commands', 'agents', 'hooks',
  'shared', 'scripts', 'bin', 'vendor', 'references', 'prompts', 'catalog',
])

/**
 * Copy the upstream resources a bundle reads into `<bundle>/plugin`.
 *
 * Upstream resources are read through `${CLAUDE_PLUGIN_ROOT}`, which the bundle
 * resolves to this snapshot. Shipping them keeps the tarball self-contained:
 * `plugins/builder` does not exist next to an installed package.
 *
 * The snapshot also gets its own `package.json`. Every bundle declares
 * `"type": "module"` for its own entry point, and `plugin/` inherits that, so
 * Node loaded the upstream CommonJS programs (the bundled MCP proxy and LSP
 * host use `require`) as ES modules and they died on start with
 * `ReferenceError: require is not defined in ES module scope`. A package.json
 * in `plugin/` makes it a package boundary with its own type.
 * @param pluginDir - the upstream plugin directory.
 * @param bundleDir - the bundle directory to write into.
 */
export function snapshotPlugin(pluginDir, bundleDir) {
  for (const entry of snapshotEntries) {
    const from = join(pluginDir, entry)
    if (!existsSync(from)) continue
    // `cpSync` overwrites and adds, it never removes: a file upstream deleted
    // stayed in the snapshot and shipped as if it were current. Clearing the
    // entry first makes the copy the only source of what is there.
    const to = join(bundleDir, 'plugin', entry)
    if (existsSync(to)) rmSync(to, { recursive: true, force: true })
    cpSync(from, to, {
      recursive: true,
      force: true,
      // A hook that has been run leaves a `__pycache__` beside it. `.gitignore`
      // keeps that out of the repository but `npm pack` does not read it, so
      // the class files would ship in the tarball: stale bytecode that pins a
      // Python version, for a script the user already has.
      filter: source => !/[\\/](?:__pycache__|\.pytest_cache)(?:[\\/]|$)/u.test(source),
    })
  }
  const target = join(bundleDir, 'plugin')
  if (existsSync(target)) {
    writeFileSync(join(target, 'package.json'), `${JSON.stringify(PLUGIN_PACKAGE, null, 2)}\n`)
  }
}

/**
 * The marker that keeps `plugin/` on CommonJS.
 *
 * Its `description` is deliberately not a plugin name: nothing should mistake
 * this boundary marker for an installable package.
 */
export const PLUGIN_PACKAGE = Object.freeze({
  name: 'dsh-sf-plugin-resources',
  private: true,
  type: 'commonjs',
  description: 'Marks the bundled upstream tree as CommonJS; the bundle entry point stays ESM.',
})

/**
 * Write one converted bundle.
 * @param pluginDir - the upstream plugin directory.
 * @param options - `{ outRoot }` where bundles are written.
 * @returns `{ dir, files, identity }` or undefined when the plugin is skipped.
 */
export function renderBundle(pluginDir, options = {}) {
  const outRoot = options.outRoot ?? dshRoot
  const loaded = readManifest(pluginDir)
  if (loaded === undefined) return undefined
  const { manifest } = loaded
  const identity = pluginIdentity(manifest)
  const dir = join(outRoot, identity.slug)
  if (identity.slug === PILOT) {
    // The pilot is hand-written, but its `plugin/` is not: `pluginRoot()` reads
    // resources from it, so it must track upstream like every other snapshot.
    // This returned early before, which is why the pilot's snapshot drifted
    // several upstream releases behind while the generated bundles stayed current.
    if (existsSync(join(dir, 'plugin'))) snapshotPlugin(pluginDir, dir)
    return undefined
  }
  mkdirSync(dir, { recursive: true })

  // Shared runtime modules: every bundle ships its own copy so the package is
  // self-contained once installed, and its modules import `./lib` relatively.
  for (const entry of ['lib', 'lifecycle.js', 'guards.js', 'command.js', 'preset.js']) {
    const from = entry === 'lib' ? join(dshRoot, entry) : join(dshRoot, PILOT, entry)
    if (!existsSync(from)) continue
    const to = join(dir, entry)
    cpSync(from, to, {
      recursive: true,
      force: true,
      // Tests exercise the shared modules in place; a published bundle needs
      // none of them and would ship a second copy of the whole suite.
      filter: source => !/[\\/]__tests__(?:[\\/]|$)/u.test(source),
    })
    // The shared hook modules are written against the pilot's layout, where
    // they sit one level below `lib`; copied beside `lib` they import `./lib`.
    if (/\.js$/u.test(entry) && existsSync(to)) {
      writeFileSync(to, readFileSync(to, 'utf8').replaceAll("from '../lib/", "from './lib/"))
    }
  }

  const index = renderIndex(manifest, identity)
  snapshotPlugin(pluginDir, dir)
  writeFileSync(join(dir, 'index.js'), index)
  const patch = renderPatch(pluginDir, manifest, identity, { publish: true })
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  writeFileSync(join(dir, 'README.md'), renderReadme(pluginDir, manifest, identity))
  writeFileSync(join(dir, 'icon.svg'), renderIcon(identity.slug))
  mkdirSync(join(dir, 'locale'), { recursive: true })
  writeFileSync(join(dir, 'locale', 'en.json'), JSON.stringify({
    meta: {
      title: manifest.displayName ?? identity.slug,
      description: manifest.description ?? '',
    },
  }, null, 2) + '\n')
  const files = ['index.js', 'cordis.patch.yml', 'README.md', 'icon.svg', 'locale', 'lib', 'plugin', 'lifecycle.js', 'guards.js', 'command.js', 'preset.js']
  writeFileSync(join(dir, 'package.json'), JSON.stringify(bundleManifest(manifest, identity, files), null, 2) + '\n')
  return { dir, files, identity }
}

/**
 * Every upstream plugin that is not the pilot.
 * @returns upstream plugin directory names.
 */
export function upstreamPlugins() {
  if (!existsSync(upstreamRoot)) return []
  return readdirSync(upstreamRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && readManifest(join(upstreamRoot, entry.name)) !== undefined)
    .map(entry => entry.name)
    .sort()
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const only = argv.includes('--plugin') ? argv[argv.indexOf('--plugin') + 1] : undefined
  const names = only === undefined ? upstreamPlugins() : [only]
  const written = []
  for (const name of names) {
    const result = renderBundle(join(upstreamRoot, name), { outRoot: dshRoot })
    if (result !== undefined) written.push(result.dir)
  }
  process.stdout.write(`converted ${written.length} plugin(s):\n${written.map(dir => `  ${dir}`).join('\n')}\n`)
}








