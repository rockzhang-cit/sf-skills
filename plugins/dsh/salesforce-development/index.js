/**
 * Salesforce Development for DeepSeek Harness.
 *
 * The upstream plugin (`plugins/builder/salesforce-development`) is a Claude
 * Code / Codex plugin: skills, slash commands, an agent, hooks and MCP servers.
 * This bundle republishes those components through DSH services instead of
 * copying them, so the upstream tree stays the only source of truth.
 *
 * Components land on DSH like this:
 *
 *   skills/            -> ctx.skills.registerProvider (read in place)
 *   commands/*.md      -> ctx.commands.register     (see ../lib/commands.js)
 *   agents/*.md        -> @deepseek-ai/dsh-agent-preset (see ./preset.js)
 *   hooks (plugin.json)-> ctx.tools.guard + lifecycle (see ./hooks.js)
 *   .mcp.json          -> @deepseek-ai/dsh-mcp-client rows in cordis.patch.yml
 *
 * Every component is optional: a profile without `systemPrompt` or
 * `commands` still loads the skills, because losing the plugin to a missing
 * optional service would be the worse failure.
 *
 * @module dsh-sf-salesforce-development
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverSkills, filterSkills, toProviderItems, getSkill } from './lib/skills.js'
import { projectScoped } from './lib/project-scope.js'
import { discoverCommands, registerCommands, commandDefinition } from './lib/commands.js'
import { discoverAgents, presetDefinition, personaSection, commandPresetRows } from './lib/agents.js'
import { applyLifecycle } from './lifecycle.js'
import { applyPreToolUseGuards } from './guards.js'
import { PAINTED_INSTRUCTION, PAINT_COMMANDS, paintExpected, runCommandPaint } from './paint.js'

export const name = 'dsh-sf-salesforce-development'

/**
 * The published package name, which is what a Cordis row `name` must match.
 *
 * A preset row is mounted inside the profile that installed this bundle, so its
 * `name` is resolved as a module id there: `dsh-sf-salesforce-development` names
 * no installed module once the package ships under the `@rockzhang` scope, and
 * every command row failed with "never started". Reading the field keeps the two
 * spellings from drifting apart again.
 */
const PKG = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).name

/**
 * The services this bundle publishes through.
 *
 * A preset row mounts this module a second time as that one command's
 * publisher, and Cordis refuses a service the row did not inject: with
 * `skills` alone, every `command-*` row failed with
 * `cannot get property "commands" without inject`. The list matches what the
 * entry point actually touches, so a profile missing one of them degrades
 * instead of going dark.
 */
export const inject = ['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents']

/** Provider name reported on every skill this bundle publishes. */
export const PROVIDER = 'sf-salesforce-development'

/**
 * Rank places these skills with user-level skills rather than above the
 * project's own `AGENTS.md`-scoped tree.
 */
export const RANK = 600

/** Upstream plugin directory, relative to the repository root. */
export const UPSTREAM = 'plugins/builder/salesforce-development'

/**
 * Locate the repository root from this file's location.
 *
 * Only valid inside a checkout: a package installed from npm has no
 * `plugins/builder` three levels up. Runtime code must use `pluginRoot()`.
 * @returns the absolute repository root.
 */
export function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
}

/**
 * Locate the upstream resources this bundle ships.
 *
 * The generator copies them into `<bundle>/plugin`, so the answer is the
 * same in a checkout and in an installed package.
 * @returns the absolute bundled upstream directory.
 */
export function pluginRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), 'plugin')
}

/**
 * Resolve the upstream plugin directory.
 * @param configured - `config.sourceDir`, an override for unusual layouts.
 * @returns the absolute upstream directory.
 */
export function upstreamDir(configured) {
  return typeof configured === 'string' && configured !== ''
    ? resolve(configured)
    : pluginRoot()
}

/** Default configuration; mirrors `userConfig` in the upstream plugin.json. */
export const DEFAULT_CONFIG = Object.freeze({
  sourceDir: undefined,
  /** A preset row's agent-declared skill subset; undefined publishes all. */
  skills: undefined,
  ui_mode: 'full',
  skills_first: 'enforce',
  plugin_match_sensitivity: 'standard',
  headless_360_enabled: 'disabled',
  /** Off by default: upstream telemetry uploads to a Salesforce endpoint. */
  telemetry: 'off',
  /** Off by default: upstream auto-deploy writes to a non-production org. */
  auto_deploy: 'off',
  /**
   * Preset-only: one upstream command body, so an agent preset can publish
   * this bundle's slash commands into its own subtree (see
   * `commandPresetRows`). Null on the host row.
   */
  command: undefined,
})

/**
 * Config values each key accepts, copied from the upstream `userConfig` so a
 * profile written for Claude Code keeps working unchanged. `telemetry` and
 * `auto_deploy` are narrower than upstream on purpose (see DEFAULT_CONFIG).
 */
const CONFIG_ENUMS = Object.freeze({
  ui_mode: ['full', 'plain', 'off'],
  skills_first: ['enforce', 'advisory', 'off'],
  plugin_match_sensitivity: ['off', 'low', 'standard', 'high'],
  headless_360_enabled: ['disabled', 'enabled'],
  // The DSH port uploads nothing unless a later stage wires telemetry, so the
  // only accepted value documents that guarantee.
  telemetry: ['off'],
  auto_deploy: ['off', 'non-production'],
})

/**
 * A readable description for a command that arrived without one.
 *
 * The registry refuses an empty description, so a preset row that lost the
 * upstream text still registers: the last segment names the command, and the
 * prefix names the plugin that owns it.
 * @param commandName - the namespaced command name, `<provider>-command-<name>`.
 * @returns a human-readable fallback.
 */
function commandDisplayName(commandName) {
  const tail = String(commandName).split('-command-').at(-1) ?? commandName
  return `${UPSTREAM.split('/').at(-1)}: ${tail}`
}

/**
 * Resolve a raw config value to its effective value.
 * @param key - config key.
 * @param value - the user-supplied value, possibly undefined.
 * @returns the validated value, or the default when absent.
 */
function valueOf(key, value) {
  if (value === undefined || value === null) return DEFAULT_CONFIG[key]
  const accepted = CONFIG_ENUMS[key]
  if (accepted !== undefined && !accepted.includes(value)) {
    throw new TypeError(`${name}: ${key} must be one of ${accepted.join(', ')}; got ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * The effective configuration for a raw row config.
 * @param value - user-supplied overrides.
 * @returns the effective config with every key present.
 */
export function resolveConfig(value) {
  const raw = value ?? {}
  const config = {}
  for (const key of Object.keys(DEFAULT_CONFIG)) config[key] = valueOf(key, raw[key])
  config.sourceDir = valueOf('sourceDir', raw.sourceDir)
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills) || raw.skills.some(skill => typeof skill !== 'string' || skill === '')) {
      throw new TypeError(`${name}: skills must be a list of non-empty strings`)
    }
    config.skills = [...new Set(raw.skills)]
  }
  if (raw.commandBody !== undefined || raw.commandName !== undefined) {
    if (typeof raw.commandBody !== 'string' || typeof raw.commandName !== 'string') {
      throw new TypeError(`${name}: commandBody and commandName must both be strings when either is set`)
    }
    if (raw.commandDescription !== undefined && typeof raw.commandDescription !== 'string') {
      throw new TypeError(`${name}: commandDescription must be a string when set`)
    }
    if (raw.commandHint !== undefined && typeof raw.commandHint !== 'string') {
      throw new TypeError(`${name}: commandHint must be a string when set`)
    }
    config.command = Object.freeze({
      name: raw.commandName,
      body: raw.commandBody,
      // The command registry rejects an empty description, and a preset row is
      // the only thing that carries the upstream one, so a missing value falls
      // back to the namespaced name rather than to ''.
      description: raw.commandDescription ?? commandDisplayName(raw.commandName),
      ...raw.commandHint === undefined ? {} : { hint: raw.commandHint },
    })
  }
  return config
}

/**
 * Plugin config schema.
 *
 * DSH validates a row's config through the standard-schema protocol, so the
 * schema must expose `~standard.validate`; without it activation fails with
 * "Cannot read properties of undefined (reading 'validate')". Plain function
 * properties keep the standard keywords (`parse`, `validate`, `describe`)
 * free for callers that expect a schemastery schema.
 * @param value - user-supplied overrides.
 * @returns the effective config (the schema applied to a value).
 */
export function Config(value) {
  return resolveConfig(value)
}

Object.defineProperty(Config, '~standard', {
  enumerable: true,
  value: Object.freeze({
    version: 1,
    vendor: name,
    validate: (value) => {
      try {
        return { value: resolveConfig(value) }
      } catch (error) {
        return { issues: [{ message: error.message, path: [] }] }
      }
    },
  }),
})

/**
 * Submit one prompt as an ordinary turn on the invoking agent.
 *
 * Slash commands are model instructions, so the handler hands the rendered
 * body to the agent that received the command. `followup` queues a turn of its
 * own (DSH may refuse it synchronously while the agent is mid-turn), and
 * `steer` is the documented fallback that reaches the next step boundary; when
 * neither exists the command reports failure instead of pretending to run.
 *
 * The message is built by shape rather than through
 * `createUserMessage` from `@deepseek-ai/dsh-llm`: a bundle is loaded by the
 * host, not linked into it, so upstream packages are not resolvable from this
 * directory. The shape is the durable `UserMessage` the session log records:
 * a stable id, `role`, text content, and the `user` producer source.
 * @param agent - the agent the command arrived on.
 * @param text - the rendered command body.
 */
export function submitPrompt(agent, text) {
  const message = Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
  // The delivery methods live on the agent itself: `dsh-agent-loop` exposes
  // `followup` (queue a new turn), `steer` (next step) and `inject` (next step,
  // no wake). Reaching through `agent.inbox` found nothing, so every command
  // threw. `followup` is right here: a slash command asks for a completed turn,
  // and it wakes the driver, which `inject` deliberately does not.
  if (typeof agent?.followup === 'function') agent.followup(message)
  else if (typeof agent?.steer === 'function') agent.steer(message)
  else if (typeof agent?.inject === 'function') agent.inject(message)
  else throw new Error(`${name}: the invoking agent cannot receive a queued turn`)
}

/** Commands whose upstream body targets a host DSH does not use. */
const COMMAND_OVERRIDES = Object.freeze({
  'plugin-install': 'DSH manages plugin installation with `plugin_manager`. Do not run the upstream plugin-install flow or any `claude`/`codex` plugin command. Tell the user to install a bundle with `plugin_manager install_bundle`; use `/plugin-recommendations status` to inspect the recommendation setting.',
})

/**
 * Publish this bundle's components on the host context.
 *
 * @param ctx - the plugin's Cordis context.
 * @param source - absolute upstream plugin directory.
 * @param config - resolved plugin configuration.
 */
function publish(ctx, source, config) {
  const logger = ctx.logger
  const warn = message => logger?.warn?.(`${name}: ${message}`)

  // A preset mounts one instance per command; that instance publishes only its
  // command, never a second copy of the skills, presets or hooks.
  if (config.command !== undefined) {
    const record = {
      name: config.command.name.replace(/:.*/u, ''),
      description: config.command.description,
      hint: config.command.hint ?? '',
      manualOnly: false,
      tools: [],
      body: config.command.body,
      file: '',
    }
    const definition = commandDefinition(record, submitPrompt)
    definition.name = config.command.name
    const register = () => ctx.commands.register(definition)
    if (typeof ctx.effect === 'function') ctx.effect(register)
    else register()
    return
  }

  const skillsDir = join(source, 'skills')
  const skippedSkills = []
  const discovered = discoverSkills(skillsDir, PROVIDER, skill => skippedSkills.push(skill))
  for (const skill of skippedSkills) warn(`skipped skill directory "${skill}" (no usable frontmatter or SKILL.md)`)
  const records = filterSkills(discovered, config.skills, skill => warn(`skill filter names "${skill}", which this bundle does not publish`))
  // A plugin that ships no skills directory is a command-only plugin, not a
  // broken one.
  if (discovered.length === 0 && existsSync(skillsDir)) warn(`no skills found under ${skillsDir}`)
  else if (discovered.length > 0 && records.length === 0) warn(`skill filter matched none of the ${discovered.length} skills`)

  if (records.length > 0) {
    // Published only inside a Salesforce DX project. A profile serves every
    // project on the machine, so a global catalog would spend ~15k tokens of
    // Salesforce instructions in a session that is not about Salesforce.
    // `SF_SFDX_PROJECT_ROOT` pins one answer, which is the one case where the
    // project is known before any session exists.
    const always = typeof config.sourceDir === 'string' && config.sourceDir !== ''
    const register = () => ctx.skills.registerProvider(() => projectScoped({
      name: PROVIDER,
      list: async () => toProviderItems(records, PROVIDER, RANK),
      get: async candidate => getSkill(records, candidate, PROVIDER, RANK),
    }, { always: always || process.env.SF_SFDX_PROJECT_ROOT !== undefined }))
    if (typeof ctx.effect === 'function') ctx.effect(register)
    else register()
    logger?.info?.(`${name}: published ${records.length} skills from ${source}`)
  }

  const commands = discoverCommands(join(source, 'commands'), file => warn(`skipped command "${file}"`))
  // The upstream command bodies for the paint-table commands say the surface
  // is already shown. DSH has no paint channel, so run the same script and
  // prepend what it printed; a command outside the table is body-only.
  const paint = (record, invocation) => {
    if (!PAINT_COMMANDS.has(record.name)) return Promise.resolve('')
    const cwd = invocation.agent?.session?.header?.cwd
    return runCommandPaint(ctx, {
      source,
      config,
      command: record.name,
      args: invocation.rawInput ?? '',
      cwd: typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd(),
      sessionId: String(invocation.agent?.session?.id ?? ''),
    }).then(surface => {
      // A produced surface replaces the upstream body: that body is host
      // boilerplate ("already shown, do not redraw") and should not be shown
      // to the user as a message.
      if (surface !== '') return { surface, prompt: PAINTED_INSTRUCTION }
      if (!paintExpected(record.name, invocation.rawInput)) return { surface: '' }
      return {
        surface: '',
        prompt: 'No Salesforce surface was produced for this command in this session. Do not claim one is shown; report the facts as unknown.',
      }
    })
  }
  const registered = registerCommands(ctx, commands, submitPrompt, warn, undefined, { root: source, paint, overrides: COMMAND_OVERRIDES })
  if (registered > 0) logger?.info?.(`${name}: registered ${registered} slash commands`)

  // The `preset-*` rows in this bundle's `cordis.patch.yml` name `./preset.js`,
  // so the file is the evidence that the declared shape is in play. A checkout
  // that has not generated the patch has no such file and takes the runtime
  // fallback instead.
  const declared = existsSync(new URL('./cordis.patch.yml', import.meta.url))
    && /^\s*- id: preset-/mu.test(readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8'))
  publishAgents(ctx, source, commands, warn, logger, declared)

  const hooks = readHooks(source, warn)
  if (hooks !== undefined) {
    const mounted = mountLifecycle(ctx, { source, config, hooks, warn, logger })
    if (mounted > 0) logger?.info?.(`${name}: mounted ${mounted} lifecycle hooks`)
    const guards = mountGuards(ctx, { source, config, hooks, warn, logger })
  }
}

/**
 * Mount the upstream lifecycle hooks, keeping a failure inside this component.
 * @param ctx - the plugin context.
 * @param options - `{ source, config, hooks, warn, logger }`.
 * @returns the number of hook specs mounted.
 */
function mountLifecycle(ctx, options) {
  try {
    return applyLifecycle(ctx, { ...options, owner: name })
  } catch (error) {
    options.warn(`lifecycle hooks could not be mounted: ${error instanceof Error ? error.message : String(error)}`)
    return 0
  }
}

/**
 * Mount the upstream `PreToolUse` hooks, keeping a failure inside this component.
 * @param ctx - the plugin context.
 * @param options - `{ source, config, hooks, warn, logger }`.
 * @returns `{ applied, skipped }` hook counts.
 */
function mountGuards(ctx, options) {
  try {
    return applyPreToolUseGuards(ctx, { ...options, owner: name })
  } catch (error) {
    options.warn(`PreToolUse hooks could not be mounted: ${error instanceof Error ? error.message : String(error)}`)
    return { applied: 0, skipped: 0 }
  }
}

/**
 * Read the upstream `hooks` declaration.
 * @param source - absolute upstream plugin directory.
 * @param warn - logger sink.
 * @returns the hooks object, or undefined when absent or unreadable.
 */
function readHooks(source, warn) {
  const file = join(source, '.claude-plugin', 'plugin.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const hooks = parsed?.hooks
    return hooks !== undefined && typeof hooks === 'object' && !Array.isArray(hooks) ? hooks : undefined
  } catch (error) {
    warn(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * Publish the upstream agent as a DSH agent preset.
 *
 * DSH has no implicit agent selection, so the agent file becomes a preset the
 * user picks for a session (`agentPresets.register`). Two shapes are possible:
 *
 * - declared in `cordis.patch.yml` (`preset-*` rows naming `./preset.js`): the
 *   row mounts the preset inside an isolated subtree, so the agent's tool
 *   allow-list is enforced row by row. This is the shape every bundle ships.
 * - a plain `ctx.agentPresets.register(...)` call: no isolated subtree, but the
 *   agent's tool allow-list cannot be enforced row by row.
 *
 * Only one shape may run. `presetDefinition` prefixes its id with the provider,
 * so a runtime registration does not collide with the declared row and the
 * registry accepts both: the profile then listed `salesforce-dev` twice, once
 * per shape. The declared row wins because it carries the tool and MCP rows, so
 * a runtime preset is registered only when no `preset-*` row names this bundle.
 * @param ctx - the plugin's Cordis context.
 * @param source - absolute upstream plugin directory.
 * @param commands - records handed to each preset as command rows.
 * @param declared - whether `cordis.patch.yml` already declares this agent.
 */
function publishAgents(ctx, source, commands, warn, logger, declared) {
  const agents = discoverAgents(join(source, 'agents'), file => warn(`skipped agent "${file}"`))
  if (agents.length === 0) {
    warn(`no agents found under ${join(source, 'agents')}`)
    return
  }
  if (declared) {
    logger?.info?.(`${name}: agent preset declared in cordis.patch.yml; no runtime registration`)
    return
  }
  const rows = commandPresetRows(PROVIDER, commands, { module: PKG, sourceDir: source })
  const warnings = []
  for (const agent of agents) {
    const definition = presetDefinition(agent, { pluginRows: rows, prefix: PROVIDER })
    let registered = false
    const registerPreset = () => {
      // `register` is async, so a duplicate id rejects instead of throwing: the
      // rejection has to be awaited here or the diagnostic is lost.
      const pending = Promise.resolve(ctx.agentPresets.register(definition)).then(
        disposer => {
          registered = true
          // The registry's disposer is asynchronous; a Cordis effect may return
          // it and cordis awaits the result when the row unloads.
          return disposer
        },
        error => {
          if (error instanceof TypeError) throw error
          warnings.push(`could not register agent preset "${definition.id}": ${error.message}`)
          return undefined
        },
      )
      if (typeof ctx.effect === 'function') return pending
      pending.catch(error => warn(String(error)))
      return undefined
    }
    if (typeof ctx.agentPresets?.register === 'function') {
      try {
        if (typeof ctx.effect === 'function') ctx.effect(registerPreset)
        else registerPreset()
        if (registered && typeof ctx.effect === 'function') {
          logger?.info?.(`${name}: registered agent preset "${definition.id}"`)
          continue
        }
        if (registered) continue
      } catch (error) {
        warnings.push(`could not register agent preset "${definition.id}": ${error.message}`)
      }
    }
    // No preset registry: publish the persona so the agent's discipline still
    // reaches the model, without the per-tool enforcement a preset adds.
    if (typeof ctx.systemPrompt?.section === 'function') {
      const section = personaSection(agent, PROVIDER)
      const register = () => ctx.systemPrompt.section(section)
      if (typeof ctx.effect === 'function') ctx.effect(register)
      else register()
      warn(`agentPresets unavailable; "${agent.name}" published as system-prompt section "${section.name}"`)
    } else {
      warn(`agentPresets and systemPrompt unavailable; "agents/${agent.name}.md" not published`)
    }
  }
}

/**
 * Register this bundle's contributions on the host context.
 * @param ctx - the plugin's Cordis context.
 * @param rawConfig - plugin configuration.
 */
export function apply(ctx, rawConfig) {
  const config = Config(rawConfig)

  // A preset's command rows need no upstream tree: each carries its body.
  if (config.command !== undefined) {
    if (typeof ctx.commands?.register === 'function') {
      publish(ctx, '', config)
    } else {
      ctx.logger?.warn?.(`${name}: ctx.commands is unavailable; command "${config.command.name}" not registered`)
    }
    return
  }

  const source = upstreamDir(config.sourceDir)

  if (!existsSync(source)) {
    ctx.logger?.warn?.(`${name}: upstream plugin not found at ${source}; nothing published`)
    return
  }

  // `agentPresets` and `systemPrompt` arrive after the loader mounts later
  // rows, so the preset is published from an injected child context rather
  // than from this activation, which would otherwise see neither service.
  // `skills` and `commands` are already available here; waiting for them
  // too only delays nothing.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents'], child => {
      if (typeof child.effect === 'function') child.effect(() => publish(child, source, config))
      else publish(child, source, config)
      return
    })
    return
  }

  publish(ctx, source, config)
}
