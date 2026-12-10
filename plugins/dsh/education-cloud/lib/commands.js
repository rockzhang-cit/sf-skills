/**
 * Slash command conversion for the Salesforce DSH bundles.
 *
 * Upstream keeps its commands as Claude Code slash commands: one
 * `commands/<name>.md` per command with YAML frontmatter and a Markdown body
 * that instructs the model. The body is the contract — it is already written
 * for an agent — so the port keeps it verbatim and supplies the part DSH does
 * not: a handler that turns the invocation into one ordinary model turn.
 *
 * Frontmatter fields the upstream tree uses:
 *
 *   description             catalog summary (required in DSH)
 *   argument-hint           advertised as the command's input hint
 *   allowed-tools           ['Bash', 'Read']; mapped to the DSH tool names the
 *                           body may use and used to narrow the preset
 *   disable-model-invocation  manual-only commands, still registered here
 *
 * Bodies reference `$ARGUMENTS` for the text after the command name; the port
 * substitutes the DSH invocation's `rawInput` so the model sees the same
 * instruction a Claude Code user would trigger.
 *
 * @module dsh/lib/commands
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripFrontmatter, readFrontmatter } from './skills.js'
import { pythonCommand, dshText } from './hooks.js'

/** The DSH tool name serving each Claude Code tool the upstream bodies name. */
const TOOL_ALIASES = Object.freeze({
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  multiedit: 'Edit',
  glob: 'Glob',
  grep: 'Grep',
  task: 'Task',
  skill: 'Skill',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  todoWrite: 'TodoWrite',
})

/**
 * Map a Claude Code tool name to the DSH tool name.
 * @param tool - the name as written upstream.
 * @returns the DSH name; unknown tools pass through unchanged.
 */
export function dshToolName(tool) {
  const key = String(tool).trim().split('(')[0].trim()
  return TOOL_ALIASES[key] ?? TOOL_ALIASES[key.toLowerCase()] ?? key
}

/**
 * Read a comma-separated YAML flow list (`[Bash, Read]`) into entries.
 * @param value - raw scalar.
 * @returns trimmed entries.
 */
function flowList(value) {
  const inner = value.trim().replace(/^\[|\]$/g, '')
  return inner.split(',').map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
}

/**
 * Read the tools a command declares it may use.
 *
 * The upstream tree spells the field three ways — a YAML block list
 * (`- Bash` on its own indented line), a flow list (`[Bash, Read]`), and an
 * inline scalar — so every leading list marker is stripped before mapping.
 * @param fields - frontmatter fields from {@link readFrontmatter}.
 * @returns mapped DSH tool names; empty when the field is absent.
 */
export function declaredTools(fields) {
  const raw = fields['allowed-tools']
  if (raw === undefined || raw.trim() === '') return []
  const inner = raw.trim().startsWith('[') ? flowList(raw) : raw.split(/[\s,]+/)
  const names = inner.map(item => item.replace(/^[-*+]\s*/u, '')).map(dshToolName)
  return [...new Set(names.filter(name => name !== ''))]
}

/**
 * Substitute the invocation input and the plugin root into a command body.
 *
 * Claude Code expands `${CLAUDE_PLUGIN_ROOT}` before the model sees a command;
 * DSH has no such host step, so the bundle does it here. Forward slashes keep
 * the result usable from pwsh and a POSIX shell alike.
 * @param body - the upstream Markdown body.
 * @param rawInput - exact text after the command name, including its separator.
 * @param root - absolute upstream plugin directory, when known.
 * @returns the instruction with `$ARGUMENTS` and the root substituted.
 */
export function renderPrompt(body, rawInput, root) {
  let text = body.split('$ARGUMENTS').join(rawInput.trim())
  if (typeof root === 'string' && root !== '') {
    const normalized = root.replace(/\\/gu, '/').replace(/\/+$/u, '')
    text = text.split('${CLAUDE_PLUGIN_ROOT}').join(normalized)
    // `sf-context` is a `#!/bin/bash` shim upstream. DSH on Windows has no
    // Bash, so the first command the model runs would fail and it would have
    // to discover and invoke the module itself. Render the same module the
    // hook adapter runs, in the platform's own spelling. The quoted form is
    // replaced first: replacing the bare path inside quotes would leave a
    // stray pair around the new command.
    const interpreter = pythonCommand(process.platform).join(' ')
    const moduleFile = `${normalized}/scripts/sf_context.py`
    text = text.split(`"${normalized}/scripts/sf-context"`).join(`${interpreter} "${moduleFile}"`)
    text = text.split(`${normalized}/scripts/sf-context`).join(`${interpreter} "${moduleFile}"`)
  }
  return dshText(text)
}

/**
 * Read one command file.
 * @param file - absolute path to `commands/<name>.md`.
 * @returns the command record, or undefined when it has no usable description.
 */
export function readCommand(file) {
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const { description, fields } = readFrontmatter(content)
  const body = stripFrontmatter(content)
  if (description.trim() === '' || body === '') return undefined
  return {
    name: file.split(/[\\/]/u).pop().replace(/\.md$/u, ''),
    description,
    hint: (fields['argument-hint'] ?? '').trim(),
    manualOnly: (fields['disable-model-invocation'] ?? '').trim().toLowerCase() === 'true',
    tools: declaredTools(fields),
    body,
    file,
  }
}

/**
 * Discover every command in a plugin's `commands/` directory.
 * @param commandsDir - absolute path of the upstream `commands/` directory.
 * @param onSkip - called with the file name of each skipped entry.
 * @returns records sorted by file name.
 */
export function discoverCommands(commandsDir, onSkip = () => {}) {
  let entries
  try {
    entries = readdirSync(commandsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const records = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() && entry.name.endsWith('.md')) {
      const record = readCommand(join(commandsDir, entry.name))
      if (record === undefined) {
        onSkip(entry.name)
        continue
      }
      records.push(record)
      continue
    }
    if (entry.isDirectory()) {
      // Claude Code supports `commands/group/name.md`; DSH command names are
      // flat, so the group becomes a `group-name` prefix.
      let nested
      try {
        nested = readdirSync(join(commandsDir, entry.name))
      } catch {
        onSkip(entry.name)
        continue
      }
      for (const file of nested.sort()) {
        if (!file.endsWith('.md')) continue
        const record = readCommand(join(commandsDir, entry.name, file))
        if (record === undefined) {
          onSkip(`${entry.name}/${file}`)
          continue
        }
        records.push({ ...record, name: `${entry.name}-${record.name}` })
      }
    }
  }
  return records
}

/**
 * Build the registry definition for one command.
 *
 * The handler does not execute the command itself: the command body is an
 * instruction for the model (which owns the SF CLI, the safety rules, and the
 * skills), so the handler submits the rendered body as an ordinary turn on the
 * invoking agent and reports success.
 *
 * When `options.paint` is supplied, it is asked for the upstream surface the
 * body says is already shown (the pilot's `welcome`/`status`/`org`/`project`/
 * `discover`). The surface is prepended to the body; the handler still returns
 * success immediately, so the command registry never waits on a subprocess.
 * @param record - a record from {@link discoverCommands}.
 * @param submit - delivers one prompt to an agent: `(agent, text) => void`.
 * @param name - the registry name; the record's own name by default.
 * @param options - `{ root, paint, overrides }`: the plugin root, the surface
 *   provider, and command-name replacements for bodies that target another host.
 * @returns the `CommandDefinition` for `ctx.commands.register`.
 */
export function commandDefinition(record, submit, name = record.name, options = {}) {
  const override = typeof options.overrides?.[record.name] === 'string' ? options.overrides[record.name] : undefined
  const deliver = (invocation, result) => {
    if (override !== undefined) {
      submit(invocation.agent, override)
      return
    }
    // A painter may return a bare surface (keep the upstream body) or
    // `{ surface, prompt }` when the body is host boilerplate that should not
    // be shown: the paint-table commands use a compact DSH instruction so the
    // user does not see the upstream "already shown" prose.
    const painted = result !== null && typeof result === 'object' ? result : { surface: String(result ?? '') }
    const surface = String(painted.surface ?? '')
    const prompt = typeof painted.prompt === 'string'
      ? painted.prompt
      : renderPrompt(record.body, invocation.rawInput, options.root)
    submit(invocation.agent, surface === '' ? prompt : `${surface}\n\n---\n\n${prompt}`)
  }
  return {
    name,
    description: record.description,
    ...record.hint === '' ? {} : { input: { hint: record.hint } },
    handler: invocation => {
      if (typeof options.paint === 'function') {
        void Promise.resolve()
          .then(() => options.paint(record, invocation))
          .then(result => deliver(invocation, result), () => deliver(invocation, ''))
      } else {
        deliver(invocation, '')
      }
      return { kind: 'success' }
    },
  }
}

/**
 * Registry name of one command, including the plugin namespace.
 *
 * An agent preset runs in its own subtree and reads a command registry scoped
 * to that subtree, not the host one. So the preset mounts rows that register
 * the same commands under `<plugin>:<name>`, the spelling sessions on a preset
 * use. `:` keeps these apart from the bare host names, so no two rows claim
 * the same definition.
 * @param plugin - upstream plugin name (`salesforce-development`).
 * @param name - command name (`login`, `org`).
 * @returns the namespaced command name.
 */
export function namespacedName(plugin, name) {
  return `${plugin}:${name}`
}

/**
 * Preset rows that publish this plugin's commands into a preset's subtree.
 *
 * Each row is a self-contained shim module (`./command.js`, written by the
 * bundle) plus the command body as `<plugin>:<name>`. Bodies are rendered at
 * register time; `$ARGUMENTS` substitution and delivery to the agent happen in
 * the shim, which is a copy of `commandDefinition`'s handler.
 * @param plugin - upstream plugin name.
 * @param records - records from {@link discoverCommands}.
 * @param shimUrl - absolute `file:` URL of the shim module.
 * @returns preset plugin rows, one per command.
 */
export function commandPresetRows(plugin, records, shimUrl) {
  return records.map(record => ({
    id: `command-${record.name}`,
    name: shimUrl,
    config: {
      name: namespacedName(plugin, record.name),
      description: record.description,
      ...record.hint === '' ? {} : { hint: record.hint },
      body: record.body,
    },
  }))
}

/**
 * Command names a preset publishes, for logging and tests.
 * @param plugin - upstream plugin name.
 * @param records - records from {@link discoverCommands}.
 * @returns namespaced names in source order.
 */
export function commandNames(plugin, records) {
  return records.map(record => namespacedName(plugin, record.name))
}

/**
 * Register every discovered command on the host command registry.
 *
 * Missing `ctx.commands` is not fatal: a profile without the command service
 * still gets the skills, and the skip is reported through `warn`.
 * @param ctx - the plugin context.
 * @param records - records from {@link discoverCommands}.
 * @param submit - delivers one prompt to an agent: `(agent, text) => void`.
 * @param warn - logger sink for problems worth telling the operator about.
 * @param alias - the registry name of one record: `(record) => string`.
 * @param options - `{ root, paint }` forwarded to {@link commandDefinition}.
 * @returns the number of registered commands.
 */
export function registerCommands(ctx, records, submit, warn = () => {}, alias = undefined, options = {}) {
  if (typeof ctx.commands?.register !== 'function') {
    if (records.length > 0) warn(`commands: ctx.commands is unavailable; ${records.length} commands not registered`)
    return 0
  }
  let registered = 0
  for (const record of records) {
    const register = () => ctx.commands.register(commandDefinition(record, submit, alias?.(record) ?? record.name, options))
    try {
      if (typeof ctx.effect === 'function') ctx.effect(register)
      else register()
      registered += 1
    } catch (error) {
      warn(`commands: could not register "${record.name}": ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return registered
}
